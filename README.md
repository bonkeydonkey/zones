# Zones

I love Roon. Everything about it. Except switching zones, and grouping and ungrouping.

My first experience with multiroom audio was AirPlay. Checkboxes, on and off. Nice. Then Google Cast. We'll not talk about that. And then (a brief foray into LMS aside), Roon. This was the package I'd dreamed of. But switching between one output and another... Oof. It's just not... Roon.

This is what I'd love.

<p>
  <img src="docs/rooms-dark.png" width="32%" alt="Two pieces of music, each on its own card. The open card lists the rooms with checkboxes, volume buttons and padlocks.">
  <img src="docs/groups-dark.png" width="32%" alt="Saved groups of rooms called Dinner, Everywhere and Work.">
  <img src="docs/rooms-light.png" width="32%" alt="The same list of rooms in the light version.">
</p>

*The rooms, music and covers in these pictures are made up.*

---

## Try it

You need a Raspberry Pi with the 64-bit Raspberry Pi OS, on the same network as Roon. (The installer was tested on a Pi 5.)

1. On the Pi, open Terminal and paste this:
   ```
   curl -fL https://github.com/bonkeydonkey/zones/archive/refs/heads/main.tar.gz | tar xz && sudo bash zones-main/install.sh
   ```
2. In Roon, go to **Settings > Extensions** and enable **Zones**.
3. On your phone, open the address the installer shows.

To remove it: `sudo bash /opt/zones/uninstall.sh`

**There is no password.** Anyone on your network can use it, so keep it at home and never open it to the internet.

**As is, no support.** This is a feature request, not a product. It isn't made or endorsed by Roon Labs, and Roon is their trademark. [MIT licence](LICENSE), [other people's software it uses](THIRD-PARTY.md).
