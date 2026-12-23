package require Tk
set clicks 0
proc onClick {} {
    incr ::clicks
    set label "click $::clicks"
    error "button failed"
}
ttk::button .b -text "Click" -command onClick
pack .b
after 200 {.b invoke}
after 600 {destroy .}
