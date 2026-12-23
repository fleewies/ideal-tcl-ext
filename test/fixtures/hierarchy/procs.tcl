namespace eval util {
    proc log {msg} {
        puts $msg
    }
    proc helper {x} {
        log "x=$x"
        return $x
    }
}

proc ::main {} {
    util::helper 1
    after 100 {util::log done}
    after 200 tick
    set cmd util::log
    $cmd "dynamic"
    eval util::log eval
}

proc tick {} {
    util::log tick
}

main
button .b -command [list tick]
