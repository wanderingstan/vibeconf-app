// The name people see: menus, About, window titles.
//
// Deliberately NOT app.name. app.name comes from productName, which still says
// "Vibeconferencing" because it also names the .app bundle and the
// Application Support folder every bot profile lives in; renaming that needs a
// migration (see docs/STYLE-GUIDE.md and the bundle-rename plan). Until then,
// anything user-facing that would have said app.name says this instead.
module.exports = { DISPLAY_NAME: 'Open Meetings' };
