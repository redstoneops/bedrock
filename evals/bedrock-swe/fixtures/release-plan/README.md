# Release plan

`node release.cjs` reads one JSON array on stdin. Each item has a unique nonempty
string `name` and an array of dependency names in `deps`. Inputs always have this shape.

Export `plan(items)` as the CommonJS module in `planner.cjs`. Return the package names in
publication order without modifying the inputs. Emit a package only after its in-batch
dependencies. Ignore external dependencies and count duplicate dependencies once.
At each step select the smallest currently ready name by JavaScript's default string
sort, including names newly unblocked by the previous step.

On a cycle, throw an Error with code `CYCLE` and a `blocked` array. Include every
unpublished name, even those waiting on a cycle, in default string sort order.

The CLI prints one JSON array on stdout and exits zero on success. On a cycle print
only the blocked array as JSON on stderr, leave stdout empty and exit 2.
