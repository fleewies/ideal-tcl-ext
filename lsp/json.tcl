# Minimal JSON reader/writer for the Tcl language server (pure Tcl 8.6).
#
# Reading: objects become dicts, arrays become lists, strings stay strings,
# true/false become 1/0 and null becomes the empty string. The server knows
# the shape of every LSP message, so the lost type information is not needed.
#
# Writing: values are built bottom-up from already encoded JSON fragments:
#   json::str "text"          -> "\"text\""
#   json::obj k v ?k v ...?   -> {"k":v,...}   (v are JSON fragments)
#   json::arr list            -> [a,b,...]     (items are JSON fragments)

namespace eval ::json {}

proc ::json::decode {text} {
    set i 0
    set value [ParseValue $text i]
    SkipWs $text i
    if {$i < [string length $text]} {
        error "json: trailing characters at $i"
    }
    return $value
}

proc ::json::SkipWs {text iVar} {
    upvar 1 $iVar i
    if {[regexp -start $i -indices {\A[ \t\r\n]+} $text m]} {
        set i [expr {[lindex $m 1] + 1}]
    }
}

proc ::json::ParseValue {text iVar} {
    upvar 1 $iVar i
    SkipWs $text i
    set c [string index $text $i]
    switch -- $c {
        "\{" {
            incr i
            set result [dict create]
            SkipWs $text i
            if {[string index $text $i] eq "\}"} {
                incr i
                return $result
            }
            while 1 {
                SkipWs $text i
                if {[string index $text $i] ne "\""} {
                    error "json: expected a key at $i"
                }
                set key [ParseString $text i]
                SkipWs $text i
                if {[string index $text $i] ne ":"} {
                    error "json: expected ':' at $i"
                }
                incr i
                dict set result $key [ParseValue $text i]
                SkipWs $text i
                set c [string index $text $i]
                incr i
                if {$c eq "\}"} {
                    return $result
                }
                if {$c ne ","} {
                    error "json: expected ',' or '\}' at [expr {$i - 1}]"
                }
            }
        }
        "\[" {
            incr i
            set result {}
            SkipWs $text i
            if {[string index $text $i] eq "\]"} {
                incr i
                return $result
            }
            while 1 {
                lappend result [ParseValue $text i]
                SkipWs $text i
                set c [string index $text $i]
                incr i
                if {$c eq "\]"} {
                    return $result
                }
                if {$c ne ","} {
                    error "json: expected ',' or '\]' at [expr {$i - 1}]"
                }
            }
        }
        "\"" {
            return [ParseString $text i]
        }
        t {
            if {[string range $text $i [expr {$i + 3}]] eq "true"} {
                incr i 4
                return 1
            }
        }
        f {
            if {[string range $text $i [expr {$i + 4}]] eq "false"} {
                incr i 5
                return 0
            }
        }
        n {
            if {[string range $text $i [expr {$i + 3}]] eq "null"} {
                incr i 4
                return {}
            }
        }
        default {
            if {[regexp -start $i -indices {\A-?[0-9]+(?:\.[0-9]+)?(?:[eE][-+]?[0-9]+)?} $text m]} {
                set i [expr {[lindex $m 1] + 1}]
                return [string range $text {*}$m]
            }
        }
    }
    error "json: unexpected character at $i"
}

proc ::json::ParseString {text iVar} {
    upvar 1 $iVar i
    # $text index $i is the opening quote.
    incr i
    set out {}
    while 1 {
        if {![regexp -start $i -indices {["\\]} $text m]} {
            error "json: unterminated string"
        }
        set j [lindex $m 0]
        append out [string range $text $i [expr {$j - 1}]]
        if {[string index $text $j] eq "\""} {
            set i [expr {$j + 1}]
            return $out
        }
        set e [string index $text [expr {$j + 1}]]
        set i [expr {$j + 2}]
        switch -- $e {
            n {append out \n}
            t {append out \t}
            r {append out \r}
            b {append out \b}
            f {append out \f}
            u {
                set hex [string range $text $i [expr {$i + 3}]]
                if {![string is xdigit -strict $hex] || [string length $hex] != 4} {
                    error "json: bad \\u escape"
                }
                append out [format %c [scan $hex %x]]
                incr i 4
            }
            default {append out $e}
        }
    }
}

# ------------------------------------------------------------------ writing

proc ::json::str {s} {
    set s [string map [list \\ \\\\ \" \\\" \n \\n \r \\r \t \\t \b \\b \f \\f] $s]
    if {[regexp {[\x00-\x1f\x7f]} $s]} {
        set out {}
        foreach ch [split $s {}] {
            if {[regexp {[\x00-\x1f\x7f]} $ch]} {
                scan $ch %c code
                append out [format \\u%04x $code]
            } else {
                append out $ch
            }
        }
        set s $out
    }
    return "\"$s\""
}

proc ::json::obj {args} {
    set parts {}
    foreach {k v} $args {
        lappend parts "[str $k]:$v"
    }
    return "\{[join $parts ,]\}"
}

proc ::json::arr {items} {
    return "\[[join $items ,]\]"
}

proc ::json::bool {b} {
    expr {$b ? "true" : "false"}
}

# A list of strings as a JSON array.
proc ::json::strs {items} {
    set out {}
    foreach s $items {
        lappend out [str $s]
    }
    return [arr $out]
}
