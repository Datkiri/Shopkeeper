// ESM loader for VirtualContainer beta tests: map @minecraft/server to the
// beta mock (base mock + VirtualContainer API).
export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@minecraft/server") {
    return {
      url: new URL("./mocks/minecraft-server-beta.mjs", import.meta.url).href,
      shortCircuit: true,
    };
  }
  return nextResolve(specifier, context);
}
