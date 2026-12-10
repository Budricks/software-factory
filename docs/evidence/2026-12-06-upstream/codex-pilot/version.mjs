export function describeVersion(input) {
  if (typeof input !== 'object' || input === null || Array.isArray(input)
    || !('name' in input) || !('behind' in input) || !('reachable' in input)) {
    throw new TypeError('input muss name, behind und reachable enthalten');
  }
  if (typeof input.name !== 'string' || input.name.length === 0) {
    throw new TypeError('name muss ein nichtleerer String sein');
  }
  if (!Number.isInteger(input.behind) || input.behind < 0) {
    throw new TypeError('behind muss eine nichtnegative ganze Zahl sein');
  }
  if (typeof input.reachable !== 'boolean') {
    throw new TypeError('reachable muss Boolean sein');
  }
  if (input.reachable && input.behind > 0) {
    return { status: 'updates-available', text: `${input.name}: ${input.behind} neue Commits` };
  }
  if (input.reachable) return { status: 'current', text: `${input.name}: aktuell` };
  return { status: 'unknown', text: `${input.name}: Stand unbekannt` };
}
