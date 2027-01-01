# Zones

**A feature request for Roon, in working form.**

I've used Roon for years and I love it. My biggest frustration is choosing where the music plays. Moving it, sharing it with another room, grouping rooms and setting their volume are separate jobs in separate places.

I think it should be one screen: here is the music, here are the rooms, tick the ones you want.

So this is that screen, working with a real Roon system. I'm sharing it because I'd like Roon to have something like it built in. If you agree, tell them.

<p>
  <img src="docs/rooms-dark.png" width="32%" alt="Two pieces of music, each on its own card. The open card lists the rooms with tick boxes, volume buttons and padlocks.">
  <img src="docs/groups-dark.png" width="32%" alt="The Groups tab, with saved groups called Dinner, Everywhere and Work.">
  <img src="docs/rooms-light.png" width="32%" alt="The same list of rooms in the light version.">
</p>

*The rooms, music and covers in these pictures are made up.*

## The idea

- **Tick a room and the music plays there too. Untick it and it stops there.** Tick one and untick another, and the music moves. There is no "transfer" and no "group" to think about.
- **Each piece of music is a card** with its own controls and its own rooms.
- **Rooms that can play together sit in the same box**, so you never have to work out what is compatible.
- **Save a set of rooms** and send the music there with one tap.
- **Volume is next to each room**, one step at a time, so nothing gets loud by accident.
- **Lock a room** and this page can't send music to it. Useful for an amplifier that is also the TV's sound. (Roon's own apps can still play there.)

It's a web page, so it works on any phone, tablet or computer at home.

## As is, with no support

This is a demonstration, not a product. I don't offer support, take bug reports or plan updates. It works in my home and may not work in yours. You're welcome to copy it, change it and build on it.

It isn't made, endorsed or supported by Roon Labs. Please don't ask them for help with it.

## Before you install

- **The page has no password.** Anyone on your home network can use it to control your music. Never open it to the internet, for example with port forwarding on your router.
- You need a Roon system that already works, and a Raspberry Pi 3 or newer (or Zero 2 W) with the **64-bit** Raspberry Pi OS, on the same network as Roon.
- **What has been tested:** installing, starting again after a restart, and uninstalling, all on a Raspberry Pi 5 with the Debian 13 version of Raspberry Pi OS. That test had no connection to Roon. The everyday use with Roon has been on a small PC, not a Pi. Other models haven't been tried.

## Install

**1.** On the Pi, open Terminal, paste this line and press Enter. It may ask for the Pi's password.

```
curl -fL https://github.com/bonkeydonkey/zones/archive/refs/heads/main.tar.gz | tar xz && sudo bash zones-main/install.sh
```

**2.** In Roon, open **Settings**, then **Extensions**, and enable **Zones**.

**3.** On your phone, open the address the installer shows at the end. It looks like `http://192.168.0.20:3001`.

It finds Roon by itself and starts whenever the Pi starts. To update, run the same line again. Your groups and locks are kept.

If it says port 3001 is already used, run `sudo PORT=3005 bash zones-main/install.sh`.

## Uninstall

```
sudo bash /opt/zones/uninstall.sh
```

This removes everything the installer added, including your saved groups.

## For the curious

`index.js` connects to Roon, `rooms.js` works out which Roon calls a change needs and checks each one, `web.js` serves `public/index.html`, and `groups.js` and `locks.js` keep the groups and locks. The app uses Roon's own public extension libraries.

To try the page with pretend rooms and no Roon, with Node.js 20 or newer: `npm ci`, `npm run demo`, then open http://localhost:3999. `npm test` runs the tests, also with a pretend Roon.

If something goes wrong, `journalctl -u zones` shows what it has been doing.

## Licence

[MIT](LICENSE): do what you like with it, at your own risk. The parts it downloads from others are listed in [THIRD-PARTY.md](THIRD-PARTY.md).

Roon is a trademark of Roon Labs LLC.
