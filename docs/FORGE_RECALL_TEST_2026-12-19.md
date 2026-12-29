# Private conversation recall

On December 19, 2026, an on-demand query with `forge_memory_recall` returned evidence from earlier conversations on Forge 2026.12.13. Automatic Remember failed in that setup. The two paths need separate checks because automatic recall also depends on Gateway permissions and Active Memory.

## Follow-up on OpenClaw 2026.12.23

Forge 2026.12.22 passed a disposable Gateway test with synthetic owner data, a scripted model, and local Ollama and Qdrant stand-ins.

1. Seed a private owner transcript with a unique code. Keep the vector store empty.
2. Open a second private session for the same agent. Ask for the code without including it in the question.
3. Confirm the search helper starts without the code, receives it from `forge_memory_recall`, and passes it to the final answer. Verify zero point writes and no calls to `forge_memory_store`.

The standard CLI request received an access denial. The owner-authorized test using `--admin` returned the code. This covers the Gateway webchat test path. Ordinary channel DMs still need independent verification.
