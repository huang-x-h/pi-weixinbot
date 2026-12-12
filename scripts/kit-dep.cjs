/**
 * 发布前把 pi-bot-kit 依赖从本地路径切换为 registry 版本。
 *
 * 本地开发用 "file:../pi-bot-kit"（免发布即可联调），
 * 但这个 spec 会被原样打进 npm 包，用户装到的是坏依赖，
 * 所以 publish 前必须换成 registry 版本。
 *
 * 用法：npm publish  （prepublishOnly 自动调用）
 * 切回本地：npm run kit:local
 */

const fs = require("node:fs");
const path = require("node:path");

const pkgPath = path.join(__dirname, "..", "package.json");
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));

const target = process.argv[2] === "local" ? "file:../pi-bot-kit" : "^1.0.0";
if (!pkg.dependencies?.["pi-bot-kit"]) {
  console.error("[kit-dep] package.json 里没有 pi-bot-kit 依赖，无需切换");
  process.exit(0);
}
if (pkg.dependencies["pi-bot-kit"] === target) {
  console.log(`[kit-dep] pi-bot-kit 已是 ${target}`);
  process.exit(0);
}

pkg.dependencies["pi-bot-kit"] = target;
fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
console.log(`[kit-dep] pi-bot-kit → ${target}`);
