# Introduction
For relational databases I have the [brModelo](https://github.com/chcandido/brModelo), the tool I used in college to draw ER diagrams. For document based databases I have nothing equivalent and free. Hackolade and Moon Modeler are paid desktop programs.

Curly is my plan to build this missing tool: a modeller for document based databases that runs in the browser.

The name comes from `{}`, the glyph of a document.

I considered two other paths before this one and dropped both. An Obsidian plugin would lock the tool inside Obsidian, and the tool should be open to anyone with a browser. Adding a document mode to brModelo would mean working on a dead repository in a language I do not want to maintain.

# The idea
Relational modelling has one right answer: normalize. Document modelling does not. The shape of a document comes from the queries the application makes, so the same domain gives different models depending on how it is read.

Because of this, drawing boxes is the easy part and deciding what to embed is the hard part. Curly exists for that decision: it shows the choice between embedding and referencing directly, and it reports the things that make a shape wrong on its own terms, like an array nothing bounds or a document heading for the 16MB limit.

Curly is for teaching and for getting a model right. It does not know the queries an application makes, and it does not try to. Judging a shape against the reads needs the queries, which is a different tool, and mixing the two would make both harder to learn from.

# How it works
The model is a text file, not a binary saved by a GUI. The file is the source of truth and the diagram is a rendered view of it. This makes the model diffable in Git and it avoids the format problem that killed brModelo.

The two relationships of the model are the only thing the diagram really needs to show:
- **Embed**: containment, drawn as a nested box.
- **Reference**: a pointer to another collection, drawn as an arrow.

Choosing between these two is document modelling, so the drawing has to make the choice obvious at a glance.

Built:
- A linter for the known problems: unbounded array growth against the 16MB limit, deep nesting, massive fan out, a document over the size limit.
- Document size estimation from cardinality guesses, to see a collection approaching the size limit before it happens.

Still to build:
- Import from real data. I paste some JSON documents and Curly infers the collections, the optional fields and the polymorphic variants.
- The MongoDB schema design patterns (bucket, subset, computed, extended reference, polymorphic) as templates I can insert with the reason attached.

# Exports
- JSON Schema.
- MongoDB `$jsonSchema` validators.
- Types for the application (Zod, Mongoose, Pydantic).
- Sample documents generated from the model.
- SVG and PNG of the diagram.

MongoDB is the first target. Firestore and DynamoDB are different enough to distort the model if I chase them early, so they come later or never.

# Technical decisions
No frameworks. The project is TypeScript, ES modules and the browser APIs, and it is served as static files with no backend.

The diagram renders to SVG in the DOM, not to canvas. Each collection is a `g` element and each field is a `text` element, so hit testing, focus, text selection and accessibility come from the browser instead of being written by hand. Pan and zoom is a transform on the `viewBox`, and dragging is `pointerdown` and `pointermove` with a captured pointer.

The model file reads like a sample document, with types where the values would be. A collection is a name and a block, embedding is a nested `{}` and a reference is `ref(other)`.

The parser is a hand written recursive descent. I control the error messages this way, and the error messages matter because a student reading them is the audience. Nothing in the pipeline throws: every stage returns what it understood together with its diagnostics, so a file with mistakes still draws.

The diagram is editable, and an edit never regenerates the file. A gesture produces a list of text patches against source spans, the patches are applied and the file is reparsed. This is why comments and formatting survive a drag.

I will not write a layout engine. The box positions live in the model file as layout hints, so I drag a box and the file records where it is.

Straight lines between the box borders are enough to start. Orthogonal routing that dodges boxes is a real algorithm and it cannot block the first version.

# What the first version does
- Writes the model as text and draws it as a diagram.
- Edits from either side. Clicking a name or a type on the diagram changes it, dragging a box places it and writes `@at`, and dragging a handle onto another collection makes the field a reference.
- Reports every mistake with its line, and keeps drawing whatever it understood.
- Exports JSON Schema, a MongoDB `$jsonSchema` validator and sample documents. The project has a name, taken from the file it was opened from, and every export is named after it.
- Opens and saves `.curly` files, and keeps the buffer across a reload.
- Follows the system light or dark theme, with a button to override it.

The linter is what makes Curly different from a drawing program. The grammar also reserves a top level `@name { }` form, so anything that is not a collection has somewhere to go later without breaking a file written today.

# Project locations
Local project:
```text
~/personal/curly
```

Github repository:
```text
git@github-personal:rafael-dutr4/Curly.git
```

The site:
```text
https://rafael-dutr4.github.io/Curly/
```

# Deploy
A push to `master` builds and publishes to Github Pages. The compiled output is not committed, so the workflow in `.github/workflows/pages.yml` runs the tests, compiles and publishes the result.

# Routine tasks
Run the tests:
```bash
cd ~/personal/curly
npm test
```

Type check and build:
```bash
npm run check
npm run build
```

Serve it locally:
```bash
npm run serve
```

# Current status
- The first version is live and the site is published.
- The whole pipeline works: lexer, parser, resolve, layout, SVG rendering, the edit layer and the exporters.
- The diagram is editable, and the text file stays the source of truth.
- The two examples in `examples/` are covered by tests, so a language change that breaks one fails the build.
- Access patterns are out of scope. The tool is for modelling, not for query planning.

##### References
https://github.com/rafael-dutr4/Curly
https://rafael-dutr4.github.io/Curly/
https://github.com/chcandido/brModelo
