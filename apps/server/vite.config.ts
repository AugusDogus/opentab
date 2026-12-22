import { defineConfig } from "vite";
export default defineConfig({
  build: {
    rolldownOptions: {
      input: [
        "index.html",
        "privacy/index.html",
        "support/index.html",
        "terms/index.html",
        "auth/success/index.html",
        "login/index.html",
      ],
    },
  },
});
