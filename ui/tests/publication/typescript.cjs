const ts = require("typescript");

// Use the repository's TypeScript compiler without booting Nuxt or reading .env.
module.exports = {
  process(source, filename) {
    const result = ts.transpileModule(source, {
      compilerOptions: {
        inlineSources: true,
        module: ts.ModuleKind.ESNext,
        sourceMap: true,
        target: ts.ScriptTarget.ES2022,
      },
      fileName: filename,
    });
    return { code: result.outputText, map: result.sourceMapText };
  },
};
