export default {
  presets: [
    [
      "@babel/preset-typescript",
      {
        onlyRemoveTypeImports: true,
        rewriteImportExtensions: true,
      },
    ],
  ],
  sourceMaps: true,
};
