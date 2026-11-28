# GameMenu Universal: update channel

GameMenu (by hihellohejo) checks `version.json` on this branch a few seconds after a game opens. If `build` is higher than its own, it downloads `url`, checks `sha256`, and swaps itself in the Tweaks folder. The new version loads the next time the game is opened.

To release an update: build and sign the dylib, replace `GameMenu.dylib`, then bump `version` and `build` and set the new `sha256` in `version.json`.
To move the channel later: set `"moved_to": "https://.../version.json"` here, and older copies follow it.
