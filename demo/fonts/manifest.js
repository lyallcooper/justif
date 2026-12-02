// Written by tools/fonts/build.py from its manifest and the files it
// built; npm run check:fonts fails when this is out of date.
//
// One entry per family the typeface menu offers, under the CSS family it
// is served as. smallCaps: it draws its own (smcp). smallCapsFamily: a
// separate small-caps design to set them in instead. oldstyleFigures:
// prose should ask it for proportional oldstyle figures. monospace: its
// faces are fixed-pitch. pageFont: it sets the page's own text, so its
// faces are preloaded.
export const FAMILIES = [
  {
    "family": "Junicode",
    "pageFont": true,
    "smallCaps": true,
    "smallCapsFamily": null,
    "oldstyleFigures": false,
    "monospace": false,
    "faces": [
      {
        "family": "Junicode",
        "file": "Junicode-Roman-2.230.woff2",
        "style": "normal",
        "weight": "300 700",
        "stretch": "75% 125%"
      },
      {
        "family": "Junicode",
        "file": "Junicode-Italic-2.230.woff2",
        "style": "italic",
        "weight": "300 700",
        "stretch": "75% 125%"
      }
    ]
  },
  {
    "family": "Coelacanth",
    "pageFont": false,
    "smallCaps": true,
    "smallCapsFamily": null,
    "oldstyleFigures": false,
    "monospace": false,
    "faces": [
      {
        "family": "Coelacanth",
        "file": "Coelacanth-Roman-0.9.0.woff2",
        "style": "normal",
        "weight": "400"
      },
      {
        "family": "Coelacanth",
        "file": "Coelacanth-Italic-0.9.0.woff2",
        "style": "italic",
        "weight": "400"
      },
      {
        "family": "Coelacanth",
        "file": "Coelacanth-Bold-0.9.0.woff2",
        "style": "normal",
        "weight": "700"
      }
    ]
  },
  {
    "family": "EB Garamond",
    "pageFont": false,
    "smallCaps": true,
    "smallCapsFamily": null,
    "oldstyleFigures": true,
    "monospace": false,
    "faces": [
      {
        "family": "EB Garamond",
        "file": "EBGaramond-Roman-1.003.woff2",
        "style": "normal",
        "weight": "400 800"
      },
      {
        "family": "EB Garamond",
        "file": "EBGaramond-Italic-1.003.woff2",
        "style": "italic",
        "weight": "400 800"
      }
    ]
  },
  {
    "family": "Alegreya",
    "pageFont": false,
    "smallCaps": true,
    "smallCapsFamily": null,
    "oldstyleFigures": false,
    "monospace": false,
    "faces": [
      {
        "family": "Alegreya",
        "file": "Alegreya-Roman-2.009.woff2",
        "style": "normal",
        "weight": "400 900"
      },
      {
        "family": "Alegreya",
        "file": "Alegreya-Italic-2.009.woff2",
        "style": "italic",
        "weight": "400 900"
      }
    ]
  },
  {
    "family": "Source Serif 4",
    "pageFont": false,
    "smallCaps": true,
    "smallCapsFamily": null,
    "oldstyleFigures": false,
    "monospace": false,
    "faces": [
      {
        "family": "Source Serif 4",
        "file": "SourceSerif4-Roman-4.004.woff2",
        "style": "normal",
        "weight": "200 900"
      },
      {
        "family": "Source Serif 4",
        "file": "SourceSerif4-Italic-4.004.woff2",
        "style": "italic",
        "weight": "200 900"
      }
    ]
  },
  {
    "family": "Newsreader",
    "pageFont": false,
    "smallCaps": false,
    "smallCapsFamily": null,
    "oldstyleFigures": false,
    "monospace": false,
    "faces": [
      {
        "family": "Newsreader",
        "file": "Newsreader-Roman-1.003.woff2",
        "style": "normal",
        "weight": "200 800"
      },
      {
        "family": "Newsreader",
        "file": "Newsreader-Italic-1.003.woff2",
        "style": "italic",
        "weight": "200 800"
      }
    ]
  },
  {
    "family": "Roboto Slab",
    "pageFont": false,
    "smallCaps": true,
    "smallCapsFamily": null,
    "oldstyleFigures": false,
    "monospace": false,
    "faces": [
      {
        "family": "Roboto Slab",
        "file": "RobotoSlab-Roman-2.002.woff2",
        "style": "normal",
        "weight": "100 900"
      }
    ]
  },
  {
    "family": "Iosevka",
    "pageFont": false,
    "smallCaps": false,
    "smallCapsFamily": null,
    "oldstyleFigures": false,
    "monospace": true,
    "faces": [
      {
        "family": "Iosevka",
        "file": "Iosevka-Regular-34.8.0.woff2",
        "style": "normal",
        "weight": "400"
      },
      {
        "family": "Iosevka",
        "file": "Iosevka-Italic-34.8.0.woff2",
        "style": "italic",
        "weight": "400"
      },
      {
        "family": "Iosevka",
        "file": "Iosevka-Bold-34.8.0.woff2",
        "style": "normal",
        "weight": "700"
      }
    ]
  },
  {
    "family": "IM Fell English",
    "pageFont": false,
    "smallCaps": false,
    "smallCapsFamily": "IM Fell English SC",
    "oldstyleFigures": false,
    "monospace": false,
    "faces": [
      {
        "family": "IM Fell English",
        "file": "IMFellEnglish-Regular-3.00.woff2",
        "style": "normal",
        "weight": "400"
      },
      {
        "family": "IM Fell English",
        "file": "IMFellEnglish-Italic-3.00.woff2",
        "style": "italic",
        "weight": "400"
      },
      {
        "family": "IM Fell English SC",
        "file": "IMFellEnglishSC-Regular-3.00.woff2",
        "style": "normal",
        "weight": "400"
      }
    ]
  },
  {
    "family": "Latin Modern Roman",
    "pageFont": false,
    "smallCaps": false,
    "smallCapsFamily": "Latin Modern Roman Caps",
    "oldstyleFigures": false,
    "monospace": false,
    "faces": [
      {
        "family": "Latin Modern Roman",
        "file": "LatinModernRoman-Regular-2.004.woff2",
        "style": "normal",
        "weight": "400"
      },
      {
        "family": "Latin Modern Roman",
        "file": "LatinModernRoman-Italic-2.004.woff2",
        "style": "italic",
        "weight": "400"
      },
      {
        "family": "Latin Modern Roman Caps",
        "file": "LatinModernRomanCaps-Regular-2.004.woff2",
        "style": "normal",
        "weight": "400"
      }
    ]
  },
  {
    "family": "Roboto Flex",
    "pageFont": false,
    "smallCaps": false,
    "smallCapsFamily": null,
    "oldstyleFigures": false,
    "monospace": false,
    "faces": [
      {
        "family": "Roboto Flex",
        "file": "RobotoFlex-Roman-3.200.woff2",
        "style": "normal",
        "weight": "100 1000",
        "stretch": "25% 151%"
      }
    ]
  },
  {
    "family": "Inter",
    "pageFont": false,
    "smallCaps": false,
    "smallCapsFamily": null,
    "oldstyleFigures": false,
    "monospace": false,
    "faces": [
      {
        "family": "Inter",
        "file": "Inter-Roman-4.1.woff2",
        "style": "normal",
        "weight": "100 900"
      },
      {
        "family": "Inter",
        "file": "Inter-Italic-4.1.woff2",
        "style": "italic",
        "weight": "100 900"
      }
    ]
  },
  {
    "family": "Courier Prime",
    "pageFont": false,
    "smallCaps": false,
    "smallCapsFamily": null,
    "oldstyleFigures": false,
    "monospace": true,
    "faces": [
      {
        "family": "Courier Prime",
        "file": "CourierPrime-Regular-3.018.woff2",
        "style": "normal",
        "weight": "400"
      },
      {
        "family": "Courier Prime",
        "file": "CourierPrime-Italic-3.018.woff2",
        "style": "italic",
        "weight": "400"
      },
      {
        "family": "Courier Prime",
        "file": "CourierPrime-Bold-3.018.woff2",
        "style": "normal",
        "weight": "700"
      }
    ]
  },
  {
    "family": "IBM Plex Mono",
    "pageFont": false,
    "smallCaps": false,
    "smallCapsFamily": null,
    "oldstyleFigures": false,
    "monospace": true,
    "faces": [
      {
        "family": "IBM Plex Mono",
        "file": "IBMPlexMonoVar-Roman-1.000.woff2",
        "style": "normal",
        "weight": "100 700"
      },
      {
        "family": "IBM Plex Mono",
        "file": "IBMPlexMonoVar-Italic-1.000.woff2",
        "style": "italic",
        "weight": "100 700"
      }
    ]
  }
];
