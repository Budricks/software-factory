# Versionshinweis für einen einzelnen Baustein
Implementiere eine reine JavaScript-Funktion describeVersion(input).
input enthält name (nichtleerer String), behind (nichtnegative ganze Zahl), reachable (Boolean).
Alle ungültigen Eingaben werfen TypeError. Keine Typumwandlung.
Wenn reachable false: {status:"unknown", text:"<name>: Stand unbekannt"}, selbst wenn behind 0.
Wenn reachable true und behind 0: {status:"current", text:"<name>: aktuell"}.
Wenn reachable true und behind >0: {status:"updates-available", text:"<name>: <behind> neue Commits"}.
Keine Installation, keine IO, kein Netz. Eingabe nicht mutieren.
Export in version.mjs; Node-Tests in version.test.mjs.
