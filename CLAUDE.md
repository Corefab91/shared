# shared

Was alle Repos teilen, öffentlich: an der Wurzel das Preset von Renovate (`default.json`), das jedes
Repo erbt, und unter `packages/` je ein Paket, das die Dienste installieren, in einem Ordner, der
alles mitbringt, was es baut und prüft.

## Stakes

Criticality D (Cockburn), beim Preset und bei einem Paket aus je eigenem Grund.

- **Das Preset:** Der Runner von Renovate in `Corefab91/platform` erbt
  `github>Corefab91/shared` stündlich für jedes Repo, das er bedient. Ein falsches Preset
  erreicht innert der Stunde die Updates aller Repos: es landet von selbst, was warten sollte, oder
  keines mehr. `default.json` bleibt an der Wurzel des Default Branch; ein anderer Name oder Ort
  bricht jedes Repo.
- **Ein Paket:** Jeder Dienst, der es installiert, führt seinen Code aus, und Renovate bringt jedes
  Release in alle. Bei `packages/log` teuer: ein Dienst, der steht, weil sein Logger warf oder ohne
  Ende wartete, ein Secret in einer Zeile, eine verlorene Absturzzeile. Ob ein Schreiben blockiert,
  entscheidet nicht das Paket, sondern die Ausgabe, die ein Dienst ihm nennt.

- Mechanismus im Paket, Politik im Dienst: was ein Dienst über das hinaus maskiert, was jeder
  maskiert (seine Deny-Liste, seine Zugangsdaten, die Argumente eines Treibers), gibt er `createLog`
  als `redact`. Keine Regel aus der Domäne eines Dienstes kommt ins Paket.
- Was eine Zeile hält, ist ein Vertrag mit jedem Dienst und den Abfragen seiner Runbooks: ein Feld,
  ein Marker oder was zuerst gekürzt wird, ändert sich nur mit einer Major-Version, ebenso das API.
- Ein Paket legt nichts an die Wurzel, und seine Workflows tragen seinen Namen (`log-*.yml`): so
  startet eine Änderung am Preset seine Gates nicht, und eine am Paket nicht die des Presets.
- Release: `version` im `package.json` des Pakets auf `main` heben; `log-publish.yml` veröffentlicht
  sie, wenn die Gates grün sind, mit Provenance und ohne Token. Die erste Version eines neuen Pakets
  veröffentlicht ein Mensch von Hand, bevor es auf `main` kommt: npm richtet Trusted Publishing erst
  für ein Paket ein, das es dort gibt.
- Das Repo ist öffentlich: kein Secret; im Code eines Pakets, seinen Tests und Commits auch kein
  Hostname und kein Name eines Dienstes oder Geschäfts. Es bleibt, woran npm die Provenance prüft: die
  URL dieses Repos und der Scope im `package.json` des Pakets.
- Ein Paket schreibt englisch, Code und Kommentare; alles andere deutsch mit Schweizer `ss`.
- Was ein Dienst wissen muss, um ein Paket zu nutzen, steht als Doc Comment an dessen Export: so
  reist es in `dist/*.d.ts` mit jeder Version zu jedem Dienst und steht nur einmal. Ein README hat
  ein Paket darum nicht.
- Gates: im Ordner des Pakets `pnpm run lint`, `pnpm run typecheck`, `pnpm test`; das Preset prüft
  `preset-gates.yml` mit dem Validator von Renovate.
