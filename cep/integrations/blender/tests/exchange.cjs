const fs = require("node:fs");
const path = require("node:path");
const {after} = require("node:test");

// Explicit directories pass snapshots between AE and Blender runs. Parallel tests own isolated copies.
module.exports = function exchangeRoot(directory) {
  if (directory === undefined) {
    directory = fs.mkdtempSync(path.join(__dirname, ".qa-exchange-"));
    after(() => fs.rmSync(directory, {recursive:true}));
  }
  if (!directory || !path.isAbsolute(directory)) throw new Error("Pass a dedicated absolute output directory");
  return directory;
};
