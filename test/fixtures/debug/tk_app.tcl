package require Tk
set clicks 0
proc onClick {} {
    global clicks
    incr clicks
    puts "clicked $clicks"
    if {$clicks >= 2} {
        destroy .
    }
}
ttk::button .b -text "Click" -command onClick
pack .b
after 200 {.b invoke}
after 400 {.b invoke}
