# Map

This project was generated using [Angular CLI](https://github.com/angular/angular-cli) version 21.0.3.

## Development server

To start a local development server, run:

```bash
ng serve
```

Once the server is running, open your browser and navigate to `http://localhost:4200/`. The application will automatically reload whenever you modify any of the source files.

## Trail and hut data

```bash
npm run fetch-huts      # huts → data/huts.geojson
npm run fetch-trails    # SAC-graded trails plus unrated paths/tracks → data/trails.geojson
npm run fetch-roads     # walkable roads (streets, service roads, cycleways) → data/roads.geojson
```

`fetch-trails` and `fetch-roads` ask Overpass for the area in 0.5° tiles and cache every
finished tile in `scripts/.cache/trails` (or `.cache/roads`), so after an Overpass failure a
rerun only fetches the missing tiles (`--fresh` refetches everything). Load the files into the
backend with `..\run-map.ps1 -Import`, or one dataset with
`npm --prefix ../map-backend run import-geo -- --only roads`.

## Routing

Trails and roads in the backend database are the one routing network. The planner sends its
waypoints to `POST /api/routing/route` and the route assistant (Ask Claude) edits routes through
the same router, so a route comes out the same whoever draws it: the shortest way over all
trail grades, unrated ways and roads, with clicks snapping to a trail or road within 75 m.
Hops whose waypoints did not change keep their geometry. The hut-tour tools route on the trails
only.

## Finding hut tours with Claude Code

The Mac serves an MCP server at `http://mac.fritz.box:8092/mcp` (a local backend: `http://localhost:3001/mcp`). Claude Code
picks it up from `.mcp.json` in the repository root (or add it with
`claude mcp add --transport http wanderbook http://mac.fritz.box:8092/mcp`). Its tools:

- `search_huts`: find hut ids by name or area
- `hut_stages`: one-day stages from a hut, with km, ascent, time and SAC grades
- `plan_hut_tour`: multi-day tours within grade, distance and ascent limits
- `save_tour`: save a tour as a map route (reload the map to see it)

Then ask, for example: "Find an easy 4-day hut tour, T2 at most and under 1000 m of ascent a
day, around Sölden."

## Deployment on the Mac mini

`..\deploy.ps1` builds the frontend here and installs it with the backend in `~/wanderbook` on the
Mac (http://mac.fritz.box:8092, home network only: the app has no login). `--copy-db` also replaces
the Mac's database with this PC's.

| Path on the Mac | Content |
| --- | --- |
| `~/wanderbook/app`, `app.prev` | current and previous version |
| `~/wanderbook/config.env` | port, photo share, hut research on/off |
| `~/wanderbook/data` | database and photo previews |
| `~/wanderbook/backups` | daily backup at 02:20, 30 kept |
| `~/wanderbook/logs` | `wanderbook.log`, `backup.log` |

The backup holds the user's own data (tours, photo notes, chapters, hut research), not the map
data, which `import-geo` loads again. To restore one, on the Mac:

```bash
launchctl bootout gui/$(id -u)/ch.codeschmiede.wanderbook
cd ~/wanderbook/app
../runtime/node/bin/node scripts/restore.mjs ../backups/wanderbook-<date>.sqlite
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ch.codeschmiede.wanderbook.plist
```

## Code scaffolding

Angular CLI includes powerful code scaffolding tools. To generate a new component, run:

```bash
ng generate component component-name
```

For a complete list of available schematics (such as `components`, `directives`, or `pipes`), run:

```bash
ng generate --help
```

## Building

To build the project run:

```bash
ng build
```

This will compile your project and store the build artifacts in the `dist/` directory. By default, the production build optimizes your application for performance and speed.

## Running unit tests

To execute unit tests with the [Vitest](https://vitest.dev/) test runner, use the following command:

```bash
ng test
```

## Running end-to-end tests

For end-to-end (e2e) testing, run:

```bash
ng e2e
```

Angular CLI does not come with an end-to-end testing framework by default. You can choose one that suits your needs.

## Additional Resources

For more information on using the Angular CLI, including detailed command references, visit the [Angular CLI Overview and Command Reference](https://angular.dev/tools/cli) page.
