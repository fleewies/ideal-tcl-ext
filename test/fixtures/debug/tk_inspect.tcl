package require Tk
ttk::frame .f
ttk::label .f.title -text "Inspector"
button .f.ok -text OK -command onOk
grid .f.title -row 0 -column 0
grid .f.ok -row 1 -column 0 -padx 4
pack .f -fill both -expand 1
label .hidden -text "not managed"
bind .f.ok <Enter> {set ::entered 1}
interp create kid
load {} Tk kid
kid eval {button .kb -text Kid; pack .kb}
proc onOk {} {
    set clicked 1
    return $clicked
}
# "ready" once the window is on screen. The test changes the button's text
# to Go: then the program clicks it.
set ready 0
proc poll {} {
    if {!$::ready && [winfo viewable .f.ok]} {
        set ::ready 1
        puts ready
        flush stdout
    }
    if {[.f.ok cget -text] eq "Go"} {
        .f.ok invoke
    } else {
        after 50 poll
    }
}
poll
