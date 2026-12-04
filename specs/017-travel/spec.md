# 017: Travel, a real tool for the trip spreadsheet

Status: Draft · Author: Scott McCarty · Date: 2026-12-03 · Issue: #291

## Why
Scott keeps each trip in a spreadsheet (General Information and Itinerary tabs) and the details he needs on the day in the To-do "Travel" list: the hotel room, the airport parking spot, the trip dates. Neither is editable comfortably on a phone, works offline, or can be driven by an agent, and the spreadsheet keeps no record of what changed.

## Behaviour
- A Travel tab lists trips: Upcoming (the default), Past and All. Each card shows the dates, destination, hotel and room, parking and a countdown, which covers what the To-do Travel list held.
- A trip opens in place: its facts (hotel, room, airport, parking, flight, rental car, address, confirmation, purpose, notes), its itinerary grouped by day, the itinerary total, and its history.
- The trip is the spreadsheet's General Information (Trip Name, Departure Date, Return Date, Trip Map) plus hotel, room, airport and parking, which replace the To-do Travel list.
- The itinerary is the spreadsheet's Itinerary tab, typed after schema.org's reservations. Each row has a Type (Flight, Train, Bus, Boat, Car, Taxi, Lodging, Food, Activity) and a Step: a booking's start and end are two rows (Depart/Arrive, Pick Up/Drop Off, Check In/Check Out; Food and Activity have none). Type and Step are separate columns. Plus Status (Idea, Booked, Paid, Cancelled; the retired To book reads as Idea), Date, Time, Country, City, Map, Reservation (provider, detail, confirmation number), Cost with its currency, Description and Notes. The table is the app column's width: the time sits under the date and the country under the city (each pair edits together), and Description and Notes take what the fixed columns leave. Rows from the first sheet's Event column convert on read (Check In → Lodging · Check In, Depart → Flight, Train, Bus or Boat by the text). Rows keep plan order within a day; a new row goes after its day's rows, and a row is dragged to its place (dropped on another day it takes that date).
- Event is colour-coded as in the sheet: Depart blue, Arrive green, Check In pink, Check Out red, Activity light blue.
- On a wide screen the itinerary is the sheet's table with a Total row; on a phone, cards grouped by day with the event's colour. Each day has its own add button. Map is a place name that opens a map search (or a link); links in Notes are clickable. Rows edit in place: Type, Step and Status are chips that open a picker, and any other cell an editor floating over it so nothing in the table moves (Enter or leaving saves, Escape cancels, Tab moves along the row). Day follows from Date, and a new row appears blank in the table ready to type. Each editor is exactly the size of the cell it edits: Place is city over country, Date is date over time, and text cells (Map, Reservation, Description, Notes) are the text over its link, stored as `[text](url)` and shown as the text with a ↗ that opens the link. Cost, date and time are free text ("€580", "1/25", "3:30p"). A trip card in the list shows only its name, dates, countdown, Room and Parking. The total sits at the foot of the Cost column; costs in other currencies total in USD at the ECB's daily reference rates ("≈ $2,096.40", with "€580.00 + $1,470.00 at ECB rates of Dec 3" beside it). The server fetches them (no key, cached six hours); each trip keeps the rates it last got, so totals work offline, refresh at most twice a day while the trip is ahead or under way, and freeze once it is over. Rates live outside the history. The Map column is labelled Location. A trip shows two facts, Room and Parking (the airport folded in: "CLE 3B North"), on its card in the list and above its itinerary, plus its Notes; all three edit in place the same way. The other trip fields stay in Edit trip. The service worker keeps the app shell, so the tab opens offline with what IndexedDB holds. On a phone a tapped card opens its fields in the card. Each change is one history entry.
- No dialogs: + Trip saves a trip and opens it with its name ready to type; the name, dates and destination edit in place, status is a chip and the family calendar a toggle. An existing trip comes over by handing its data to an agent, which builds it through MCP.
- Everything is editable on a phone, from IndexedDB first, so it reads and edits with no connection and syncs when one returns.
- Calendar (.ics) downloads the trips marked for the family calendar: one all-day event per trip with the hotel, room, flight and parking, plus Arrive and Depart rows.
- MCP: list_trips, get_trip_details, travel_summary, create_trip, update_trip, delete_trip, list_itinerary (optionally one date), add/update/move/delete_itinerary_item, travel_history (searchable), undo_travel_change, travel_calendar_ics.

## History
- The server writes it. Every write (web sync or MCP) is diffed against the stored trips and appends one entry per created, changed or deleted trip, with field-level before and after values. A created or deleted trip keeps its full record, so a delete loses nothing.
- A client cannot remove or rewrite it: the sync payload's own history is ignored.
- Entries are hash-chained, so a hand edit to the Drive file shows as a broken chain (travel_history reports `chain_intact`).
- Until a sync lands, the browser shows its own pending entries. Signed out they are the whole history.
- Any entry can be undone, in the UI or with undo_travel_change: a field or a row's field goes back, an added row is removed, a removed row returns, a reorder is reversed, a created trip is deleted and a deleted one restored. An undo is refused when something it touches changed again since, so a later edit is never silently lost. The undo is itself an entry (naming the one it reverts), so it can be undone.
- Each trip's history is searchable by field, value or row.

## Storage
`plugins/travel/data.json` in the user's Drive: `{"trips": [...], "history": [...]}`. IndexedDB stores `trips` and `travel_history`. Like the other plugins' data, it syncs through Google Drive only, not pCloud.

## Open
- Family calendar: a private subscribe URL (no new OAuth scope) or writing to Google Calendar (adds the calendar.events scope). v1 ships the .ics download only.
- The General Information tab's fields beyond the ones above.
