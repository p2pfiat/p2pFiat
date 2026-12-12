// Opening once more, with an LP that offers manifest v7 (and v8 for its own watchtowers).
process.env.LP_V7 = "1";
await import("./open-limit.test.mjs");
