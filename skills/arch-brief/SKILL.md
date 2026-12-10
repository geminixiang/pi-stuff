---
name: arch-brief
description: Use for a bird’s-eye view of a codebase with as-is layers, data flows or sequence diagrams, a glossary tied to source, or a one-page architecture brief with a tailnet URL. Also fits questions about trust boundaries, state, blast radius, trade-offs, or as-is vs. to-be.
---

# One-page architecture brief

Lead with the answer: in one or two sentences, say what this system does and who owns the important state or decision. Use the reader’s language. The deliverable is a single HTML file they can open offline or read on their phone, not a diagram gallery.

1. **Trace the code first.** Record the revision and scope. Follow entry points, calls, messages, storage and tests. Pick 2–4 flows that explain the system, including a failure path when it changes the conclusion. Distinguish what the checkout implements from what is deployed; label proposals and unknowns.
2. **Draw structure, then time.** Show the as-is layers with responsibilities, named edges and state owners. For each flow, use a sequence diagram with the same participant names, the initiating action, ordered messages and the point at which the outcome is known. Caption each diagram with its takeaway. Add a trust boundary, stateful/stateless distinction, single point of failure and blast radius, trade-off table or decision record only if it answers the question. Keep any to-be view separate from as-is.
3. **Ground the glossary.** Group terms under **Structure**, **Flow**, and **Trade-offs**. For each, say what it means *here* and cite a real repository-relative file plus symbol or revision-pinned line. Omit terms you cannot locate. Check every arrow and term against those sources.
4. **Compose and inspect.** Reuse an available diagram tool: e.g. use installed Archify for architecture and sequence diagrams, or pre-render Mermaid to static SVG locally. Do not build a renderer or require one in the browser. Embed diagrams and CSS in the HTML; avoid remote scripts, fonts and images. Give figures text descriptions. Use a viewport meta tag, short labels and a glossary that stacks on narrow screens. Open the actual file at phone width (e.g. 375 px): read the arrows and labels, check for clipping or horizontal page scroll, and confirm it needs no network assets.

## Share privately

Keep the report outside the repository unless asked otherwise. Serve **only** a dedicated directory containing the finished HTML, not the checkout, scratch files or symlinks. If Tailscale is absent or disconnected, return the local file instead. Do not use Funnel.

- Check local listeners and `tailscale serve status --json`. Choose unused local and HTTPS ports; do not reuse an existing Serve or Funnel endpoint. If a port is claimed before setup finishes, choose another rather than replacing anything.
- Run `python3 -m http.server LOCAL_PORT --bind 127.0.0.1 --directory REPORT_DIR` with `bash_bg` and keep its job ID. Verify the expected page at loopback before attaching Serve. Substitute the actual ports and quote the directory path.
- Use `tailscale serve --bg --https=HTTPS_PORT http://127.0.0.1:LOCAL_PORT`. Confirm the exact route is tailnet-only and fetch the returned HTTPS URL to verify it serves this report. If setup fails, remove only what you created and report the local file; do not advertise an unverified URL.
- Hand back the conclusion, verified URL, absolute HTML path and shutdown instructions with real values: `tailscale serve --https=HTTPS_PORT off`, then `bash_bg_kill` for the origin job. Never reset the host’s Serve configuration.
