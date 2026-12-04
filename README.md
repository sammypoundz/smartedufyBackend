# smartedufyBackend

## AI provider

AI image analysis and report-template generation use OpenRouter. Set these
variables in the backend environment:

```env
OPENROUTER_API_KEY=your-openrouter-api-key
OPENROUTER_MODEL=google/gemini-3.5-flash
```

`OPENROUTER_MODEL` is optional; the default is `google/gemini-3.5-flash`.
Choose a vision-capable model available to your OpenRouter account.
