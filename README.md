# AutoPrompt Agent v2.1

AutoPrompt Agent is a Manifest V3 Chrome extension that sequences prompts in supported AI chat tabs. It waits for a response to finish, then types and sends the next configured prompt. It supports per-tab settings, prompt sequences, cycle/repeat modes, maximum rounds, stop phrases, error stops, selector teaching, diagnostics, and a keyboard shortcut.

## Supported sites

ChatGPT, Claude, Gemini, Google AI Studio, DeepSeek, Grok, Perplexity, and Microsoft Copilot. ChatGPT, Claude, and Gemini have dedicated DOM adapters; other listed sites use generic detection and may require selector teaching or may not work reliably as their interfaces change.

## Install locally

1. Download or clone this repository.
2. Open `chrome://extensions` in Chrome.
3. Enable Developer mode.
4. Click Load unpacked and select the folder containing `manifest.json`.
5. Reload a supported AI chat tab and open the extension popup.

## Use

Enter one or more prompts separated by a line containing `---`, choose Cycle, Sequence, or Repeat last, set a maximum round count and delay, then press Start. Use Pause or `Alt+Shift+A` to pause the current tab.

## Safety and privacy

- This extension can automatically send prompts as the signed-in user. Review sequences before starting; messages can consume provider quota or trigger actions in the connected AI service.
- It runs content scripts on the AI-provider hosts listed in `manifest.json` and interacts with their page DOM.
- Prompt configuration and run state are stored in Chrome extension storage. The source does not define a remote backend or send prompt text to a developer-controlled server.
- It inspects visible response text locally for stop phrases and error messages. Debug reports include page/DOM details, recent logs, the host name, and a short prefix of prompts that were sent; review a report before sharing it.
- Automatic retries can be imperfect when provider interfaces change. Supervise runs, especially sequences with consequential instructions.

This is an independent project source release, not a Chrome Web Store listing or an independently security-audited product.
