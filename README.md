# Snowfall Alert · Uttarakhand

Live temperatures and a 7-day snow outlook for 60 places across Uttarakhand:
hill stations, pilgrimage sites, treks and high points, and district HQs in Garhwal and Kumaon.

- Data: [Open-Meteo](https://open-meteo.com/) forecast API (free, no key). Each place's own elevation is sent, so mountain temperatures are corrected for altitude. 60 places are fetched in 3 batched requests.
- Snow chance per day combines snowfall (cm), chance of precipitation and temperature:
  - **High**: ≥5 cm with ≥50% chance, or ≥10 cm
  - **Medium**: ≥1 cm with ≥30% chance, or ≥3 cm
  - **Low**: a dusting, a snow weather code, or a cold, wet day (min ≤0 °C, max ≤4 °C)
  - **None**
- Updates itself every 15 minutes (as often as Open-Meteo refreshes current conditions), shows a Live / Updating / Out of date / Offline indicator with "updated X min ago" and a countdown to the next update, marks places where it is snowing right now, and when the tab comes back after being away; manual Refresh button; the last good data is saved in the browser and shown if the API fails (with automatic retries at 1, 3 and 10 minutes).
- Sort (best snow chance, most snow, coldest, highest, A–Z), filter by region and kind of place, search, "only places with snow", and a Leaflet/OpenStreetMap map with markers coloured by snow chance.
- Search any place in Uttarakhand, not just the 60 built in: villages, treks and peaks such as Kasar Devi, Nag Tibba or Chaukori. Results come from Open-Meteo Geocoding (GeoNames, with heights) and OpenStreetMap Nominatim, limited to Uttarakhand. "+ Add" puts the place on your list with its own live weather and 7-day snow chance (forecast for its exact point and height); added places are saved in your browser and can be removed.

Plain HTML/CSS/JS, no build step. Places live in `js/places.js`.

## Run locally

```bash
python3 -m http.server 8795 --directory .
```

## Deploy

`render.yaml` describes a free Render static site (publish path `.`).
