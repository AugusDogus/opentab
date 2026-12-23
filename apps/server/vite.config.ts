import { defineConfig } from "vite";
export default defineConfig({
  build: {
    rolldownOptions: {
      input: [
        "index.html",
        "privacy/index.html",
        "support/index.html",
        "review/index.html",
        "terms/index.html",
        "auth/success/index.html",
        "login/index.html",
        "pair/index.html",
      ],
    },
  },
});
