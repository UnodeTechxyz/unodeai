# Source and adaptation

Original resources: anthropics/skills, commit e4bb5d960d87126ff3b3a8af1a104b7db67560ba, skills/docx.
https://github.com/anthropics/skills/tree/e4bb5d960d87126ff3b3a8af1a104b7db67560ba/skills/docx

Archive SHA-256: 28cc73b0b22d9129002f027bc2420d2a0faef0313e8806d4624adb80f0c2ea08. License: Apache-2.0, retained in LICENSE.txt.
The 61 original files are retained; the original SKILL.md is relocated to references/upstream/SKILL.md. The v0.9.113 adaptations to LibreOffice helper scripts (explicit executable arguments, Python 3.10 or newer entry-point checks, and tolerant accept_changes temporary-profile cleanup) are marked in upstream-files.json with both upstream and shipped identities; other original files are preserved byte-for-byte. Active SKILL.md is adapted for UnodeAi tool availability, installed resource paths, dependency tiers and verification. upstream-files.json maps original to shipped paths with exact hashes. RUNTIME.md documents helper effects and limits. UnodeAi adds these adaptation/provenance files; the external skills/resource-manifest.json records the shipped tree identity. No upstream endorsement is implied.

UnodeAi original files: references/unode/report-organization-en.md and references/unode/report-organization-zh.md are written by UnodeAi, licensed under the MIT License (the UnodeAi project license, see the repository LICENSE), and are not upstream files; they are not listed in upstream-files.json. The same two files ship in the docx and pptx skills.
