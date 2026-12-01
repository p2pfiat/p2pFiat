// The LP's forced exit, once more, for contracts whose dispute leaves hold a party's key.
process.env.CONTRACT = "v4";
await import("./lp-exit.test.mjs");
