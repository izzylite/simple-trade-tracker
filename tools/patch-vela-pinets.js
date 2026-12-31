#!/usr/bin/env node
/**
 * Patches the Pine compiler that @luxalgo/vela-pinets bundles into its Web Worker (pinets),
 * run by `postinstall` so every install (local and Vercel) gets it.
 *
 * The bug: Pine runs a `var` declaration's initializer once, on the first bar. pinets defers
 * it only when it is a direct drawing call (`var b = box.new(...)`). When the initializer
 * calls a user-defined function (`var obs = make_boxes(5)`), pinets calls that function on
 * EVERY bar and throws the result away. Any drawings the function makes pile up as orphans
 * and push the script's real drawings past max_*_count, so older ones vanish (seen with
 * "ICT Liquidity & Sessions": 10 hidden order-block boxes per bar left only the last day of
 * session boxes).
 *
 * The fix: a `var` initializer that is a user-function call (`$.call(...)` once compiled)
 * becomes a thunk, which `initVar` already evaluates on the first bar only.
 *
 * Idempotent. Fails the install if the code it patches is not found, so an upgrade of
 * @luxalgo/vela-pinets is re-checked instead of silently shipping the bug again.
 */
const fs = require('fs');
const path = require('path');

const MARKER = '/*jt-var-fn-thunk*/';
const DIST = path.join(__dirname, '..', 'node_modules', '@luxalgo', 'vela-pinets', 'dist');
/** What the app loads: the worker bundle is an inline string inside each of these. */
const FILES = ['index.js', 'index.cjs'];

// `else if(a==="var")h=A.createInitVarCall(c,n.init,` (minified names vary by build)
const ANCHOR = /([\w$]+)==="var"\)([\w$]+)=([\w$]+)\.createInitVarCall\(([\w$]+),([\w$]+)\.init,/g;

/** `decl.init` thunked when it is `$.call(...)`, else unchanged (no quotes: it sits in a string). */
function thunked(decl) {
  const init = `${decl}.init`;
  const isUserCall =
    `${init}.type==="CallExpression"&&${init}.callee?.type==="MemberExpression"` +
    `&&${init}.callee.object?.name==="$"&&${init}.callee.property?.name==="call"`;
  const thunk = `{type:"ArrowFunctionExpression",params:[],body:${init},expression:!0,async:!1}`;
  return `${MARKER}(${isUserCall}?${thunk}:${init})`;
}

/** `source` with its var-initializer site patched; throws unless exactly one site is found. */
function patchSource(source, label) {
  let count = 0;
  const patched = source.replace(ANCHOR, (_m, kind, out, factory, target, decl) => {
    count += 1;
    return `${kind}==="var")${out}=${factory}.createInitVarCall(${target},${thunked(decl)},`;
  });
  if (count !== 1) {
    throw new Error(
      `patch-vela-pinets: expected 1 var-initializer site in ${label}, found ${count}. ` +
        '@luxalgo/vela-pinets changed: re-check the bug (tools/patch-vela-pinets.js) and update or remove this patch.',
    );
  }
  return patched;
}

function patchFile(file) {
  const full = path.join(DIST, file);
  const source = fs.readFileSync(full, 'utf8');
  if (source.includes(MARKER)) return 'already patched';
  fs.writeFileSync(full, patchSource(source, file));
  return 'patched';
}

if (require.main === module) {
  if (!fs.existsSync(DIST)) {
    console.log('patch-vela-pinets: @luxalgo/vela-pinets not installed, nothing to patch');
  } else {
    for (const file of FILES) console.log(`patch-vela-pinets: ${file} ${patchFile(file)}`);
  }
}

module.exports = { patchSource, MARKER };
