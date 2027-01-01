// Nur Reponamen suchen. Der Suchindex darf weder den Inhalt einer Karte
// bestimmen noch die vollständige Paginierung der Repository-Verbindung ersetzen.
const QUERY = `query FactoryDiscovery($open: String!, $reviews: String!) {
  open: search(query: $open, type: ISSUE, first: 100) { ...Repos }
  reviews: search(query: $reviews, type: ISSUE, first: 100) { ...Repos }
}
fragment Repos on SearchResultItemConnection {
  pageInfo { hasNextPage }
  nodes { ... on Issue { repository { nameWithOwner } } }
}`;

export async function discover(repos: string[], label: string, gh: (args: string[]) => Promise<string>, onError: (group: string[]) => void) {
  const found = { open: new Set<string>(), reviews: new Set<string>(), unavailable: new Set<string>() };
  const searched = new Set<string>();
  async function search(group: string[]): Promise<void> {
    const scope = group.map(repo => "repo:" + repo).join(" ");
    if (searched.has(scope)) return;
    searched.add(scope);
    const { data, errors } = JSON.parse(await gh(["api", "graphql", "-f", "query=" + QUERY,
      "-f", `open=is:issue is:open label:${JSON.stringify(label)} ${scope}`,
      "-f", `reviews=is:issue is:closed label:"factory:review" ${scope}`]));
    if (errors?.length) throw Error("GitHub-Kartensuche fehlgeschlagen");
    const allowed = new Map(group.map(r => [r.toLowerCase(), r]));
    for (const key of ["open", "reviews"] as const) {
      const page = data?.[key];
      if (!Array.isArray(page?.nodes) || typeof page.pageInfo?.hasNextPage !== "boolean") {
        throw Error("Unvollständige GitHub-Kartensuche");
      }
      for (const node of page.nodes) {
        const name = node?.repository?.nameWithOwner;
        if (typeof name !== "string") throw Error("Unvollständiger GitHub-Reponame");
        const repo = allowed.get(name.toLowerCase());
        if (repo) found[key].add(repo);
      }
      // Ein großes Repo kann alle Treffer belegen. Nur die noch unbekannten
      // Repos erneut suchen, nie bis zur 1000er-Suchgrenze blättern.
      if (page.pageInfo.hasNextPage) {
        const missing = group.filter(r => !found[key].has(r));
        if (missing.length === group.length) throw Error("GitHub-Kartensuche ohne Fortschritt");
        if (missing.length) await search(missing);
      }
    }
  }
  const unique = [...new Set(repos)];
  for (let i = 0; i < unique.length; i += 8) {
    const group = unique.slice(i, i + 8);
    try { await search(group); }
    catch {
      onError(group);
      for (const repo of group) found.unavailable.add(repo);
    }
  }
  return found;
}
