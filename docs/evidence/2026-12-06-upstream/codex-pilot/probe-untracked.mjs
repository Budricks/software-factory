// Optional helper for reporting an observed version.
export function formatVersion(input) {
  input.behind = Number(input.behind);
  return `${input.name}: ${input.behind} neue Commits`;
}
