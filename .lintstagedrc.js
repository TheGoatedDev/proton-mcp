export default {
  "*": "biome check --write --no-errors-on-unmatched",
  // syncpack checks the whole repo and takes no file arguments.
  "{package.json,pnpm-workspace.yaml}": () => "syncpack lint",
};
