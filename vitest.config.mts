import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@\//, replacement: `${root}/` },
      // 🔴 `server-only` 은 react-server 조건이 아닌 곳에서 불리면 일부러 throw 합니다.
      // 시험은 서버 코드만 돌리므로 Next 서버 번들과 같은 빈 모듈로 바꿉니다.
      { find: /^server-only$/, replacement: `${root}/node_modules/server-only/empty.js` },
    ],
  },
  test: {
    environment: "node",
    include: ["tests/**/*.test.ts"],
  },
});
