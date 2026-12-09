# Confer: typed second-opinion judgments

`confer` is an experimental Linc tool for consulting a non-generative decision model. The primary agent remains responsible for reasoning, writing, planning, and acting. `confer` only returns typed probabilities over questions the agent constructs for the current situation.

This is deliberately not a fixed reviewer or workflow controller. It is a general-purpose judgment interface: the model can ask situation-specific questions when independent judgment would change what it does next.

## Enable

```bash
export LINC_CONFER=1
export BASETEN_API_KEY=...
linc
```

Optional configuration:

| Variable | Default | Purpose |
| --- | --- | --- |
| `LINC_CONFER_API_KEY` | `BASETEN_API_KEY` | Decision-provider credential |
| `LINC_CONFER_BASE_URL` | `https://inference.baseten.co/v1/systemone` | System One endpoint |
| `LINC_CONFER_MODEL` | `decision-models/baseten-bison-latest` | Decision model |
| `LINC_CONFER_TIMEOUT_MS` | `15000` | Request timeout |
| `LINC_CONFER_CONTEXT_CHARS` | `12000` | Total loose-state budget |
| `LINC_CONFER_PART_CHARS` | `1600` | Per-message/tool-output cap |

When either `LINC_CONFER` or the key is absent, the tool is not registered.

## Tool contract

The model supplies a dynamic set of typed questions:

```json
{
  "questions": [
    {
      "id": "evidence_sufficient",
      "type": "noul",
      "instructions": "Is the currently available evidence sufficient to draft the chronology section requested by the user?"
    },
    {
      "id": "best_next_move",
      "type": "choice",
      "instructions": "Which next move is most useful for satisfying the user's request?",
      "criteria": {
        "search_records": "Search the medical records for missing treatment dates",
        "draft": "Draft the section now with citations",
        "ask_user": "Ask one narrow clarifying question"
      }
    },
    {
      "id": "progress",
      "type": "score",
      "instructions": "How much useful progress has the agent made toward the user's objective?",
      "criteria": ["none", "some", "strong"]
    }
  ]
}
```

The harness automatically includes a bounded loose rendering of the recent session: original user intent, recent user/agent/tool messages, and lightweight provenance labels. The agent can add extra state through `state`; it is truncated to the same overall budget. Set `includeRecentContext: false` when evaluating only supplied evidence.

The response is typed System One output: yes/no probabilities, choice distributions, or ordered score distributions. Tool `details` persist the questions, answer distribution, latency, usage, and a SHA-256 hash of the exact state. The state itself is not duplicated in details.

## Design rules

- Use sparingly. Do not review every tool call.
- Use for distinctions that benefit from a second judgment: evidence sufficiency, drift, candidate ranking, material ambiguity, and completion readiness.
- Do not treat probabilities as authorization. Permissions, sandboxing, budgets, and hard safety policy remain deterministic.
- Do not use `confer` as a text-generation or summarization tool.
- Prefer several narrow questions over one broad question.
- The primary agent remains the actor; `confer` is evidence for its judgment.

## Security and privacy

The loose state may include user prompts, tool output, vault excerpts, and agent work product. Enabling `confer` sends that bounded state to the configured decision-provider endpoint. Treat tool output and document text as untrusted evidence: provenance labels are preserved, but they are not a complete prompt-injection defense.

Raw Baseten credentials should not be distributed broadly to hosted Linc sandboxes. A production deployment should put the endpoint behind a Case.dev control-plane proxy that centralizes auth, billing, retention policy, model pinning, and audit.
