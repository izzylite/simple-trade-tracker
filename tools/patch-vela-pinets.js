#!/usr/bin/env node
/**
 * Patches the Pine runtime that @luxalgo/vela-pinets bundles into its Web Worker (pinets),
 * run on `postinstall` and `prebuild` so every install and build (local and Vercel) gets it.
 * Three bugs, each fixed by one patch:
 *
 * 1. `var-fn-thunk`. Pine runs a `var` declaration's initializer once, on the first bar.
 *    pinets defers it only when it is a direct drawing call (`var b = box.new(...)`). An
 *    initializer that calls a user-defined function (`var obs = make_boxes(5)`) ran on EVERY
 *    bar and its result was thrown away, so drawings made inside it piled up as orphans and
 *    pushed the script's real drawings past max_*_count ("ICT Liquidity & Sessions": 10
 *    hidden order-block boxes per bar left only the last day of session boxes). Fix: such an
 *    initializer (`$.call(...)` once compiled) becomes a thunk, which `initVar` already
 *    evaluates on the first bar only.
 *
 * 2. `secondary-drawings`. `request.security` re-runs the whole script on the other
 *    timeframe (a "secondary" context), where pinets silences drawing calls to save work:
 *    `line.new` returns null there. A chained call on one, e.g. `lines.get(0).set_x2(x)`, then
 *    throws (the compiler only null-guards some call shapes), the secondary run dies and every
 *    value the request asked for comes back na ("ICT Liquidity & Sessions": "Range: NaN" and
 *    no HTF candles). Fix: drawing constructors (`new`, `copy`) run normally in a secondary,
 *    as on TradingView; their setters and deletes stay silenced, so nothing extra is drawn
 *    and the secondary's drawings are never shown.
 *
 * 3. `unreached-request`. In that re-run a `request.security` call is only recorded when its
 *    line runs, so a request inside an `if` that is false on the other timeframe (e.g.
 *    `if po3_ok and barstate.islast`) has nothing recorded and pinets crashed reading it,
 *    taking the whole indicator down. Fix: such a request returns na, as one with no data
 *    already does, and the rest of the script runs. (TradingView would compute it anyway; a
 *    request at the script's top level works here too.)
 *
 * Idempotent. Fails the install if the code it patches is not found, so an upgrade of
 * @luxalgo/vela-pinets is re-checked instead of silently shipping the bugs again.
 */
const fs = require('fs');
const path = require('path');

const DIST = path.join(__dirname, '..', 'node_modules', '@luxalgo', 'vela-pinets', 'dist');
/** What the app loads: the worker bundle is an inline string inside each of these. */
const FILES = ['index.js', 'index.cjs'];

/** `decl.init` thunked when it is `$.call(...)`, else unchanged (no quotes: it sits in a string). */
function thunked(decl) {
  const init = `${decl}.init`;
  const isUserCall =
    `${init}.type==="CallExpression"&&${init}.callee?.type==="MemberExpression"` +
    `&&${init}.callee.object?.name==="$"&&${init}.callee.property?.name==="call"`;
  const thunk = `{type:"ArrowFunctionExpression",params:[],body:${init},expression:!0,async:!1}`;
  return `(${isUserCall}?${thunk}:${init})`;
}

/** Each patch: a marker left in the code, the minified site (names vary by build), the rewrite. */
const PATCHES = [
  {
    name: 'var-fn-thunk',
    marker: '/*jt-var-fn-thunk*/',
    // `a==="var")h=A.createInitVarCall(c,n.init,`
    anchor: /([\w$]+)==="var"\)([\w$]+)=([\w$]+)\.createInitVarCall\(([\w$]+),([\w$]+)\.init,/g,
    rewrite: (marker, kind, out, factory, target, decl) =>
      `${kind}==="var")${out}=${factory}.createInitVarCall(${target},${marker}${thunked(decl)},`,
  },
  {
    name: 'secondary-drawings',
    marker: '/*jt-secondary-drawings*/',
    // The `silentInSecondary` decorator: `function R(t,e,n){let r=n.value;return typeof r!=...`
    anchor: /function ([\w$]+)\(([\w$]+),([\w$]+),([\w$]+)\)\{(let|const) ([\w$]+)=\4\.value;return typeof \6!="function"\|\|\(\4\.value=function\(\.\.\.([\w$]+)\)\{return this&&this\.context&&this\.context\.isSecondaryContext\?null:/g,
    rewrite: (marker, fn, target, key, desc, decl, original, args) =>
      `function ${fn}(${target},${key},${desc}){${marker}if(${key}==="new"||${key}==="copy")return ${desc};` +
      `${decl} ${original}=${desc}.value;return typeof ${original}!="function"||(${desc}.value=function(...${args}){` +
      'return this&&this.context&&this.context.isSecondaryContext?null:',
  },
  {
    name: 'unreached-request',
    marker: '/*jt-unreached-request*/',
    sites: 2,
    // `if(Ys==-1)return NaN;let pi=Yi.params[k][Ys];` (the cached and the first-run read)
    anchor: /if\(([\w$]+)==-1\)return NaN;let ([\w$]+)=([\w$]+)\.params\[([\w$]+)\]\[\1\];/g,
    rewrite: (marker, idx, value, ctx, name) =>
      `if(${idx}==-1||${marker}!${ctx}.params[${name}])return NaN;let ${value}=${ctx}.params[${name}][${idx}];`,
  },
];

/** `source` with every patch not yet in it applied; throws unless each finds all its sites. */
function patchSource(source, label) {
  let out = source;
  for (const { name, marker, anchor, rewrite, sites = 1 } of PATCHES) {
    if (out.includes(marker)) continue;
    let count = 0;
    out = out.replace(anchor, (_m, ...groups) => {
      count += 1;
      return rewrite(marker, ...groups.slice(0, -2));
    });
    if (count !== sites) {
      throw new Error(
        `patch-vela-pinets: expected ${sites} "${name}" site(s) in ${label}, found ${count}. ` +
          '@luxalgo/vela-pinets changed: re-check the bug (tools/patch-vela-pinets.js) and update or remove this patch.',
      );
    }
  }
  return out;
}

function patchFile(file) {
  const full = path.join(DIST, file);
  const source = fs.readFileSync(full, 'utf8');
  const patched = patchSource(source, file);
  if (patched === source) return 'already patched';
  fs.writeFileSync(full, patched);
  return 'patched';
}

if (require.main === module) {
  if (!fs.existsSync(DIST)) {
    console.log('patch-vela-pinets: @luxalgo/vela-pinets not installed, nothing to patch');
  } else {
    for (const file of FILES) console.log(`patch-vela-pinets: ${file} ${patchFile(file)}`);
  }
}

module.exports = { patchSource };
