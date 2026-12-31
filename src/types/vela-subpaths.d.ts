/**
 * Types for Vela's subpath entries. `moduleResolution: node` ignores the package
 * `exports` map, so `@luxalgo/vela/workspace` has no types of its own; re-export the
 * declarations Vela ships for it under `dist/`. Runtime resolution (webpack) uses
 * `exports` and is unaffected.
 */
declare module '@luxalgo/vela/workspace' {
  export * from '@luxalgo/vela/dist/workspace';
}

declare module '@luxalgo/vela/plugin' {
  export * from '@luxalgo/vela/dist/plugin';
}

declare module '@luxalgo/vela/ui' {
  export * from '@luxalgo/vela/dist/ui';
}

declare module '@luxalgo/vela/widget' {
  export * from '@luxalgo/vela/dist/widget';
}
