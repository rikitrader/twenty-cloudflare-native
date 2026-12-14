// Extracts every GraphQL operation the shipped frontend bundle can send (name, type, variables
// with their declared types, root field) into test/fixtures/frontend-operations.json, so the
// contract test replays what the UI really sends rather than the backend's own aliases.
// Run after any frontend update: node scripts/extract-frontend-operations.mjs
import { readdirSync, readFileSync, writeFileSync } from "node:fs";

const dir = new URL("../frontend/assets/", import.meta.url);
const operations = new Map();
const typeOf = (node) => {
  // Compiled DocumentNode type: {kind:"NonNullType",type:{...}} | {kind:"ListType",type:{...}} | {kind:"NamedType",name:{...,value:"X"}}
  const list = /^\{kind:"ListType"/.test(node.replace(/^\{kind:"NonNullType",type:/, ""));
  const named = node.match(/kind:"NamedType",name:\{kind:"Name",value:"([A-Za-z0-9_]+)"/)?.[1] ?? "String";
  return `${list ? "[" : ""}${named}${list ? "]" : ""}${node.startsWith('{kind:"NonNullType"') ? "!" : ""}`;
};
const add = (op) => { if (!operations.has(op.name)) operations.set(op.name, op); };

for (const file of readdirSync(dir).filter((name) => name.endsWith(".js"))) {
  const source = readFileSync(new URL(file, dir), "utf8");
  // 1. Pre-compiled DocumentNode literals.
  for (const match of source.matchAll(/kind:"OperationDefinition",operation:"(query|mutation)",name:\{kind:"Name",value:"([A-Za-z0-9_]+)"\}/g)) {
    const rest = source.slice(match.index + match[0].length, match.index + match[0].length + 20000);
    const variables = [];
    const defs = rest.startsWith(",variableDefinitions:[") ? rest : "";
    if (defs) {
      for (const v of defs.slice(0, defs.indexOf("],directives") > 0 ? defs.indexOf("],directives") : defs.indexOf(",selectionSet")).matchAll(/variable:\{kind:"Variable",name:\{kind:"Name",value:"([A-Za-z0-9_]+)"\}\},type:(\{kind:"(?:NonNullType|ListType|NamedType)".{0,200}?\}\}+)/g)) variables.push({ name: v[1], type: typeOf(v[2]) });
    }
    const root = rest.match(/selectionSet:\{kind:"SelectionSet",selections:\[\{kind:"Field",(?:alias:\{kind:"Name",value:"[A-Za-z0-9_]+"\},)?name:\{kind:"Name",value:"([A-Za-z0-9_]+)"/)?.[1] ?? null;
    add({ name: match[2], type: match[1], variables, root, source: "document" });
  }
  // 2. Template-string documents (gql`...`).
  for (const match of source.matchAll(/(?:^|[`"'\s])(query|mutation)\s+([A-Za-z0-9_]+)\s*(\(([^)]*)\))?\s*\{\s*([A-Za-z0-9_]+)/g)) {
    const variables = [...(match[4] ?? "").matchAll(/\$([A-Za-z0-9_]+)\s*:\s*(\[?[A-Za-z0-9_]+!?\]?!?)/g)].map((v) => ({ name: v[1], type: v[2] }));
    add({ name: match[2], type: match[1], variables, root: match[5], source: "template" });
  }
}
const sorted = [...operations.values()].sort((a, b) => a.name.localeCompare(b.name));
writeFileSync(new URL("../test/fixtures/frontend-operations.json", import.meta.url), `${JSON.stringify(sorted, null, 1)}\n`);
console.log(`${sorted.length} operations (${sorted.filter((op) => op.type === "mutation").length} mutations)`);
