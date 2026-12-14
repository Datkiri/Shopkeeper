// ESM loader: redirect @minecraft/server to the sandbox mock so tests can
// import the real source files directly (no copies, no stale test doubles).
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@minecraft/server") {
    return {
      url: new URL("./mocks/minecraft-server.mjs", import.meta.url).href,
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}
