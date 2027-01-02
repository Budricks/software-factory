// Nur die vom Jobwerkzeug erzeugbaren Befundklassen an Bericht und Runner weitergeben.
export function hvDbEvidence(value, head) {
  if (value?.sha !== head || !/^[a-f0-9]{40}$/.test(head) || !Array.isArray(value.tests) || value.modified) {
    throw Error("invalid-test-evidence");
  }
  const tests = value.tests.map(row => {
    if (typeof row?.name !== "string" || !/^test:[a-z0-9]+(?:-[a-z0-9]+)*$/.test(row.name) ||
        !Number.isInteger(row.exit) || row.exit < 0 || row.exit > 255 ||
        !(row.exit === 0 ? ["PASS", "completed"] : ["assertion-failed", "test-failed"]).includes(row.output)) {
      throw Error("invalid-test-evidence");
    }
    return {name: row.name, exit: row.exit, output: row.output};
  });
  return {sha: head, tests};
}
