# Creates a small Tk window, processes events, prints the Tk version, exits.
package require Tk 8.6
wm title . "vscode-tcl-tk smoke test"
ttk::label .l -text "Hello"
ttk::button .b -text "Quit" -command exit
grid .l .b
update
puts [package present Tk]
exit 0
