export const MERMAID_INSTRUCTIONS = `Use diagrams when requested or when relationships, processes or hierarchies are clearer visually. Output a closed mermaid Markdown fence.

Supported types: flowchart (or graph), stateDiagram-v2, mindmap, gantt. Add a concise %% title: comment immediately after the diagram header.

Use standard Mermaid syntax, simple identifiers and properly quoted labels. In stateDiagram-v2, give multi-word states a quoted label with a simple id, e.g. state "In progress" as InProgress; never show underscores as word separators. Group related elements when useful. Preserve real relationships, directions and dates.

No styling, colors, fonts, directives, frontmatter, HTML, links, images, icons or interactive actions.

Limits: 8 diagrams per answer, 48 KiB, 1200 lines and 600 edges per diagram. Check syntax, identifiers and dependencies before closing the fence. Never invent information. Use text or a table if a valid diagram cannot be produced.`;
