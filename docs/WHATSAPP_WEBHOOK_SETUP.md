# WhatsApp Cloud API webhook for APEX STUDIO

## What this adds

- Meta GET verification using `WHATSAPP_VERIFY_TOKEN`.
- POST signature verification using the raw request body and `WHATSAPP_APP_SECRET`.
- Strict matching against `WHATSAPP_PHONE_NUMBER_ID`.
- Inbound messages are stored in the existing `client_conversations` and `client_messages` inbox tables.
- Provider message IDs are used as idempotency keys, so Meta retries do not create duplicate messages.
- Sender IDs are stored only as SHA-256 visitor hashes; no raw sender phone is written to the conversation record.
- Text and interactive replies are stored as readable content. Other message types are recorded as a type-only placeholder; media download/transcription is not enabled.

## Required Supabase Edge Function secrets

Set these in the Supabase Dashboard for the APEX STUDIO project. Never commit them or paste them into chat:

- `WHATSAPP_VERIFY_TOKEN`: a long random value you create; it is not the Meta access token.
- `WHATSAPP_APP_SECRET`: the App Secret from the Meta app settings.
- `WHATSAPP_PHONE_NUMBER_ID`: the WhatsApp Business Platform phone-number ID.
- Supabase injects `SUPABASE_URL` and `SUPABASE_SECRET_KEYS` automatically. The function supports the legacy `SUPABASE_SERVICE_ROLE_KEY` only as a compatibility fallback.

## Deploy and configure

1. Deploy the `whatsapp-webhook` Edge Function to the intended APEX STUDIO Supabase project.
2. Set the three WhatsApp secrets above in Edge Function secrets.
3. Use this callback URL in Meta: `https://<PROJECT_REF>.supabase.co/functions/v1/whatsapp-webhook`.
4. Enter the exact same `WHATSAPP_VERIFY_TOKEN` value in Meta's Verify Token field.
5. Subscribe the WhatsApp Business Account to the app and enable the `messages` webhook field.
6. Send a test message from a separate account and confirm it appears in the existing APEX STUDIO owner inbox.

## Important account safety

This code does not migrate, disconnect, or change the WhatsApp Business App number. It only becomes active after the business number is successfully onboarded to the Cloud API and subscribed to this webhook. Keeping the same app and number requires Meta's supported Coexistence onboarding and eligibility; do not delete or reinstall the WhatsApp Business App as part of setup.

## Rollout boundary

This commit adds code and configuration only. It does not deploy the Edge Function, add secrets, change database schema, or modify any Meta/WhatsApp account settings. The current chat schema already provides the conversation and message tables used by the function.
