import { Type } from "typebox";

export const globOptions = {
  mode: Type.Optional(Type.Union([
    Type.Literal("glob"), Type.Literal("list"), Type.Literal("exact"),
  ], { description: "glob searches recursively. list shows direct children only. exact looks up one literal name directly in path." })),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: "In list mode, pass nextOffset to resume the same listing." })),
};

export const grepOptions = {
  literal: Type.Optional(Type.Boolean({ description: "Match the given text literally, including punctuation, instead of interpreting regex syntax." })),
  scanLimit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20000, description: "Search a page of files in traversal order. Use e.g. 2000 for large trees of small files." })),
  scanOffset: Type.Optional(Type.Integer({ minimum: 0, description: "Pass nextScanOffset with the same scope and filters to continue a paged scan, even after zero hits." })),
  scanLine: Type.Optional(Type.Integer({ minimum: 1, description: "When nextScanLine is returned, pass it with scanOffset to resume content at that 1-based line. Otherwise omit it." })),
};
