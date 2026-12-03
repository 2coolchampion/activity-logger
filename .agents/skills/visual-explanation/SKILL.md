---
name: visual-explanation
description: Use when the owner asks for a visual explanation or animation, or when an example leaves a change in behavior hard to picture.
---

# Visual explanation

Choose the smallest visual that answers the owner's question. When a richer format would help, offer it as a choice in plain language. The owner can ask for a visualization by describing what they want to understand.

- Use a simple diagram for a short flow or comparison.
- Use [visual-explainer](https://github.com/nicobailon/visual-explainer/blob/916b21212eac7ed002d00ef5dd12695099775521/plugins/visual-explainer/SKILL.md) when it helps the owner step through events in a browser. Use its [state-machine guide](https://github.com/nicobailon/visual-explainer/blob/916b21212eac7ed002d00ef5dd12695099775521/plugins/visual-explainer/commands/state-machine.md) for a flow with states and transitions. For example, show an offline note pending, the server accepting it while the reply is lost, and the retry confirming the same revision.
- Use [anything2explainer](https://github.com/Vincentwei1021/anything2explainer/blob/8a2bf43cf656ee26b6b5801325f568031524896c/SKILL.md) when the owner asks for or chooses a narrated video. Use the approved Codex Cloud environment and get approval for any proposed delegation.

Use synthetic examples. Base the explanation on the accepted issue or the current code, and label proposed behavior and hand-modeled replays. Verify the output and hand over a file or preview the owner can open. Link actual test results in GitHub when the visual accompanies a PR.
