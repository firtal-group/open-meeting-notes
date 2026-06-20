# Test­guide — auto-prompt + dansk (Mac)

Denne fork tilføjer **automatisk pop-up om optagelse** (online + fysiske møder),
**manuel start af fysiske møder** (kun mikrofon) og **dansk som standard**. Alt
kører lokalt på en Mac med Apple Silicon. Brug ~10 minutter på at trykke det
igennem.

## 0. Forudsætninger

- Mac med Apple Silicon (M1+), Google Chrome, `uv` og `ffmpeg`
  (`brew install uv ffmpeg`).

## 1. Installér

```bash
git clone https://github.com/firtal-group/open-meeting-notes
cd open-meeting-notes
scripts/setup.sh --lang da            # dansk som standard, server som baggrundstjeneste
curl -s http://127.0.0.1:8765/status  # forvent {"ok":true,...,"lang":"da",...}
```

Indlæs udvidelsen i Chrome:
1. `chrome://extensions` → slå **Developer mode** til.
2. **Load unpacked** → vælg mappen `extension/`.
3. Åbn udvidelsen én gang og giv **mikrofon-adgang** (engangs-dialog).

## 2. Online møde — automatisk pop-up (ét klik)

1. Åbn et Google Meet- eller Teams-møde i en fane.
2. Forvent en **notifikation**: "Du er i et møde — Skal jeg optage dette møde?"
   med knapperne **Optag møde** / **Ignorér**.
3. Klik **Optag møde** → optagelsen starter (badge viser "REC"). Tal lidt.
4. Åbn udvidelsen → **Stop & transcribe**.
5. Vent på "Transcription done" → åbn **History** → åbn mødet → tjek at
   transskriptionen er på **dansk**.

✅ Består hvis: pop-up kom af sig selv, ét klik startede optagelsen, og teksten er dansk.

> **Vigtigst at verificere her:** ét-kliks-start af et online-møde direkte fra
> notifikationen er det punkt jeg ikke kunne teste fra min runtime (Chrome
> beslutter om en fane må optages fra en notifikation). Hvis klikket IKKE starter
> optagelsen, kommer der en besked om at trykke Start i selve udvidelsen — og den
> vej (popup → Start) er den gennemtestede fallback der altid virker.

## 3. Fysisk møde — manuel start (kun mikrofon)

1. Åbn udvidelsen.
2. Klik **"Optag fysisk møde (kun mikrofon)"**.
3. Tal i mikrofonen i 20-30 sek → **Stop & transcribe**.
4. Tjek History → mødet ligger der med dansk transskription.

✅ Består hvis: optagelsen kører uden en møde-fane, og dansk tekst kommer ud.

## 4. Fysisk møde — automatisk pop-up via kalender (valgfrit)

Kræver et iCal-feed (fanger fysiske møder, fordi de ligger i kalenderen):

1. Hent dit private iCal-link:
   - Google: Indstillinger → din kalender → **"Hemmelig adresse i iCal-format"**.
   - Outlook: Kalender → Del → Publicér → ICS-link.
2. Tilføj det og genstart tjenesten:
   ```bash
   scripts/setup.sh --lang da --calendar "https://calendar.google.com/calendar/ical/.../basic.ics"
   curl -s http://127.0.0.1:8765/calendar/now   # {"ok":true,"configured":true,"event":...}
   ```
3. Lav en kalenderaftale der starter nu (med en titel).
4. Inden for ~1 minut: forvent notifikationen **"Møde nu: <titel> — Skal jeg optage? (kun mikrofon)"**.
5. Klik **Optag møde** → mic-only optagelse starter.

✅ Består hvis: pop-up'en kommer automatisk når kalenderaftalen starter.

## 5. "hviske"-modellen — EKSPERIMENTEL (brug ikke endnu)

Standard er **large-v3 med dansk** slået til, og den transskriberer dansk meget
præcist (testet: rammer fx "lagerstyring" korrekt). Det er den anbefalede model.

Repoet indeholder også en converter til den dansk-trænede `hviske`-model, men
**MLX-konverteringen er ikke valideret endnu** — den aktuelle udgave giver forkert
output. Brug derfor `large-v3` indtil videre. (Converteren ligger i
`scripts/hf_whisper_to_mlx.py` til videre arbejde.)

## 6. Slå automatisk pop-up fra/til

I udvidelsens **Settings** → **Automatisk pop-up** → Til/Fra. (Fra stopper både
online- og kalender-pop-ups; manuel start virker stadig.)

---

### Hvad jeg IKKE kunne teste herfra
Selve optagelsen kræver Apple Silicon + Chrome + en rigtig mikrofon, så den
endelige lyd/transskriptions-test skal køres på en Mac (denne guide). Koden er
gennemgået og syntakstjekket; flow-logikken er bygget oven på det eksisterende,
fungerende optage-flow.
