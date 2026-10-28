// Reads the hook payload and does nothing with it: pure node startup cost on every tool call.
let data = "";
process.stdin.on("data", (c) => (data += c));
process.stdin.on("end", () => {
  JSON.parse(data || "{}");
  process.exit(0);
});
