# Tcl/Tk debug agent: JSON messages to the adapter and output capture.
#
# Part of debugger/agent.tcl, which sources the files of debugger/agent/ in
# order (see "Modules" there) into the ::tcldbg namespace.

# ---------------------------------------------------------------- JSON output

# JSON escapes: one `string map` (linear, also for values full of control
# characters such as ANSI colour codes or binary data).
set ::tcldbg::jsonMap [apply {{} {
    set m [list \\ \\\\ \" \\\" \n \\n \r \\r \t \\t \b \\b \f \\f]
    for {set c 0} {$c < 0x20} {incr c} {
        if {[format %c $c] ni {\n \r \t \b \f}} {
            lappend m [format %c $c] [format \\u%04x $c]
        }
    }
    lappend m \x7f \\u007f
}}]

proc ::tcldbg::jstr {s} {
    return "\"[string map $::tcldbg::jsonMap $s]\""
}

# jobj key type value ?key type value ...?  (type: s=string n=number b=bool r=raw JSON)
proc ::tcldbg::jobj {args} {
    set parts {}
    foreach {k t v} $args {
        switch -- $t {
            s { set j [jstr $v] }
            n { set j [expr {[string is double -strict $v] ? $v : 0}] }
            b { set j [expr {$v ? "true" : "false"}] }
            r { set j $v }
        }
        lappend parts "[jstr $k]:$j"
    }
    return "\{[join $parts ,]\}"
}

proc ::tcldbg::jarr {items} {
    return "\[[join $items ,]\]"
}

proc ::tcldbg::send {json} {
    variable sock
    if {$sock eq ""} return
    if {[catch {puts $sock $json; flush $sock}]} {
        # Adapter is gone: stop the program.
        set sock {}
        quit 1
    }
}

proc ::tcldbg::event {name args} {
    send [jobj type s event event s $name {*}$args]
}

proc ::tcldbg::reply {id ok body} {
    if {$ok} {
        send [jobj type s response id n $id ok b 1 body r $body]
    } else {
        send [jobj type s response id n $id ok b 0 message s $body]
    }
}

# ---------------------------------------------------------------- Output capture

# Channel transform: forwards everything written to stdout / stderr to the
# adapter as output events (works under wish on Windows too, where these
# channels are not connected to a pipe).
proc ::tcldbg::capture {category ch cmd handle args} {
    switch -- $cmd {
        initialize { return {initialize finalize write flush clear} }
        finalize - clear { return }
        flush { return }
        write {
            set data [lindex $args 0]
            set enc [chan configure $ch -encoding]
            if {$enc eq "binary"} {
                set text $data
            } else {
                set text [encoding convertfrom $enc $data]
            }
            if {$::tcldbg::covOn} {
                set text [covClean $text]
            }
            set links {}
            if {[string match {*line*} $text] && [catch {traceLinks $text} links]} {
                set links {}
            }
            if {[llength $links]} {
                event output category s $category output s $text links r [jarr $links]
            } else {
                event output category s $category output s $text
            }
            return {}
        }
    }
}
