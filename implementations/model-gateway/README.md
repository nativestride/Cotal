# @cotal-ai/model-gateway

Multi-vendor LLM gateway and Google Antigravity (`agy`) integration for Cotal (`EasyCLIProxyAPI`, `OpenRouter`, and OpenAI/Anthropic/Gemini-compatible gateways).

Enables Cotal seats and `cotal-lang` workflows (`spawn({ persona, model })`) to run **Google Antigravity (`agy` / `gemini-4-*`)**, **xAI Grok (`x-ai/grok-4`, `x-ai/grok-4-fast`)**, **Moonshot Kimi (`moonshotai/Kimi-K3.1-Pro`)**, and **DeepSeek (`deepseek/deepseek-v4.1-flash`)** using mode-`0600` tiered credential files without exposing API keys on the command line.

## Install

```bash
cotal ext add ./implementations/model-gateway
cotal help gateway
```
