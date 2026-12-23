# Tcl source parser for the language server (pure Tcl 8.6).
#
# Splits a script into commands and words following the Tcl dodekalogue,
# keeping character offsets so that every word can be mapped back to the
# document. Braced words are not parsed here: the analyzer decides which of
# them are scripts (proc bodies, if/while bodies, ...) and parses those
# ranges on demand.
#
# command: dict {start end words cmt}
#   start/end: character offsets (end exclusive); cmt: the comment lines just
#   before the command (used as documentation for procs).
# word: dict {type start end cs ce expand literal value subs incomplete}
#   type: brace, quote or bare; cs/ce: content range (inside the delimiters);
#   literal: 1 when the word has no substitution, value is then its value;
#   subs: list of command lists, one per [command substitution].
#
# Syntax errors are appended to ::tclparse::errors as {start end message}.

namespace eval ::tclparse {
    variable errors {}
    variable quiet 0
    # Optional cache of parsed script ranges, so that the linter can reuse what the analysis parsed.
    variable memo
    array set memo {}
    variable memoOn 0
}

proc ::tclparse::MemoReset {} {
    variable memo
    array unset memo
}

proc ::tclparse::Error {start end message} {
    variable errors
    variable quiet
    if {!$quiet} {
        lappend errors [list $start $end $message]
    }
}

# Parses text[i, end). With nested=1 the script ends at an unmatched "]".
# Returns {commands nextIndex}.
proc ::tclparse::Script {text i end {nested 0}} {
    variable memoOn
    variable memo
    variable quiet
    if {!$memoOn} {
        return [ScriptRaw $text $i $end $nested]
    }
    set k "$i $end $nested $quiet"
    if {![info exists memo($k)]} {
        set memo($k) [ScriptRaw $text $i $end $nested]
    }
    return $memo($k)
}

proc ::tclparse::ScriptRaw {text i end {nested 0}} {
    set cmds {}
    set cmt {}
    set newlines 0
    while 1 {
        # Command separators and blank space.
        while {$i < $end} {
            set c [string index $text $i]
            if {$c eq "\n"} {
                incr newlines
                if {$newlines > 1} {
                    set cmt {}
                }
                incr i
            } elseif {$c eq " " || $c eq "\t" || $c eq "\r" || $c eq ";" || $c eq "\f" || $c eq "\v"} {
                incr i
            } elseif {$c eq "\\" && [string index $text [expr {$i + 1}]] eq "\n"} {
                incr i 2
            } else {
                break
            }
        }
        if {$i >= $end} {
            return [list $cmds $end]
        }
        set c [string index $text $i]
        if {$nested && $c eq "\]"} {
            return [list $cmds $i]
        }
        if {$c eq "#"} {
            set ce [CommentEnd $text $i $end]
            set line [string range $text $i [expr {$ce - 1}]]
            regsub {^#+ ?} $line {} line
            lappend cmt [string trimright $line]
            set i $ce
            set newlines 0
            continue
        }
        set cmd [Command $text i $end $nested]
        dict set cmd cmt [join $cmt \n]
        set cmt {}
        set newlines 0
        lappend cmds $cmd
    }
}

# End offset (exclusive) of the comment starting at i: the first newline not
# escaped by an odd number of backslashes.
proc ::tclparse::CommentEnd {text i end} {
    set j $i
    while 1 {
        set nl [string first \n $text $j]
        if {$nl < 0 || $nl >= $end} {
            return $end
        }
        set k $nl
        set bs 0
        while {$k > $i && [string index $text [expr {$k - 1}]] eq "\\"} {
            incr bs
            incr k -1
        }
        if {$bs % 2 == 0} {
            return $nl
        }
        set j [expr {$nl + 1}]
    }
}

# Braces in a comment line are not counted: returns the end of the comment line at i, or i + 1 if i is not one.
proc ::tclparse::SkipCommentLine {text i end} {
    set ls [expr {[string last \n $text $i] + 1}]
    if {![string is space [string range $text $ls [expr {$i - 1}]]]} {
        return [expr {$i + 1}]
    }
    return [CommentEnd $text $i $end]
}

proc ::tclparse::Command {text iVar end nested} {
    upvar 1 $iVar i
    set words {}
    while 1 {
        while {$i < $end} {
            set c [string index $text $i]
            if {$c eq " " || $c eq "\t" || $c eq "\r" || $c eq "\f" || $c eq "\v"} {
                incr i
            } elseif {$c eq "\\" && [string index $text [expr {$i + 1}]] eq "\n"} {
                incr i 2
            } else {
                break
            }
        }
        if {$i >= $end} {
            break
        }
        set c [string index $text $i]
        if {$c eq "\n" || $c eq ";" || ($nested && $c eq "\]")} {
            break
        }
        lappend words [Word $text i $end $nested]
    }
    set start [dict get [lindex $words 0] start]
    set stop [dict get [lindex $words end] end]
    return [dict create start $start end $stop words $words]
}

proc ::tclparse::IsSep {text i end nested} {
    if {$i >= $end} {
        return 1
    }
    set c [string index $text $i]
    if {$c in {" " "\t" "\r" "\n" ";" "\f" "\v"}} {
        return 1
    }
    if {$c eq "\\" && [string index $text [expr {$i + 1}]] eq "\n"} {
        return 1
    }
    return [expr {$nested && $c eq "\]"}]
}

proc ::tclparse::Word {text iVar end nested} {
    upvar 1 $iVar i
    set expand 0
    if {[string range $text $i [expr {$i + 2}]] eq "\{*\}" && ![IsSep $text [expr {$i + 3}] $end $nested]} {
        set expand 1
        incr i 3
    }
    set ws $i
    set c [string index $text $i]
    set subs {}
    set incomplete 0
    if {$c eq "\{"} {
        set depth 1
        set j [expr {$i + 1}]
        set close -1
        while {[regexp -start $j -indices {[{}\\#]} $text m]} {
            set m [lindex $m 0]
            if {$m >= $end} {
                break
            }
            switch -- [string index $text $m] {
                "\\" {set j [expr {$m + 2}]}
                "#" {set j [SkipCommentLine $text $m $end]}
                "\{" {incr depth; set j [expr {$m + 1}]}
                "\}" {
                    incr depth -1
                    set j [expr {$m + 1}]
                    if {$depth == 0} {
                        set close $m
                        break
                    }
                }
            }
        }
        if {$close < 0} {
            Error $ws [expr {$ws + 1}] "missing close-brace"
            set i $end
            return [dict create type brace start $ws end $end cs [expr {$ws + 1}] ce $end \
                        expand $expand literal 1 value [string range $text [expr {$ws + 1}] end] \
                        subs {} incomplete 1]
        }
        set i [expr {$close + 1}]
        if {![IsSep $text $i $end $nested]} {
            Error $i [expr {$i + 1}] "extra characters after close-brace"
            SkipBare $text i $end $nested
        }
        return [dict create type brace start $ws end $i cs [expr {$ws + 1}] ce $close \
                    expand $expand literal 1 value [string range $text [expr {$ws + 1}] [expr {$close - 1}]] \
                    subs {} incomplete 0]
    }
    if {$c eq "\""} {
        set j [expr {$i + 1}]
        set close -1
        while {[regexp -start $j -indices {["\\\[]} $text m]} {
            set m [lindex $m 0]
            if {$m >= $end} {
                break
            }
            switch -- [string index $text $m] {
                "\\" {set j [expr {$m + 2}]}
                "\[" {
                    set j [Subst $text $m $end subs]
                }
                "\"" {
                    set close $m
                    break
                }
            }
        }
        if {$close < 0} {
            Error $ws [expr {$ws + 1}] "missing close-quote"
            set i $end
            return [dict create type quote start $ws end $end cs [expr {$ws + 1}] ce $end \
                        expand $expand literal 0 value {} subs $subs incomplete 1]
        }
        set i [expr {$close + 1}]
        if {![IsSep $text $i $end $nested]} {
            Error $i [expr {$i + 1}] "extra characters after close-quote"
            SkipBare $text i $end $nested
        }
        set raw [string range $text [expr {$ws + 1}] [expr {$close - 1}]]
        lassign [LiteralValue $raw $subs] literal value
        return [dict create type quote start $ws end $i cs [expr {$ws + 1}] ce $close \
                    expand $expand literal $literal value $value subs $subs incomplete 0]
    }
    SkipBare $text i $end $nested subs
    set raw [string range $text $ws [expr {$i - 1}]]
    lassign [LiteralValue $raw $subs] literal value
    return [dict create type bare start $ws end $i cs $ws ce $i \
                expand $expand literal $literal value $value subs $subs incomplete 0]
}

# Advances i over a bare word, collecting [command substitutions] in subsVar.
proc ::tclparse::SkipBare {text iVar end nested {subsVar {}}} {
    upvar 1 $iVar i
    if {$subsVar ne ""} {
        upvar 1 $subsVar subs
    }
    set j $i
    while 1 {
        if {![regexp -start $j -indices {[ \t\r\n;\\\[\]\f\v]} $text m]} {
            set j $end
            break
        }
        set m [lindex $m 0]
        if {$m >= $end} {
            set j $end
            break
        }
        set c [string index $text $m]
        if {$c eq "\\"} {
            if {[string index $text [expr {$m + 1}]] eq "\n"} {
                set j $m
                break
            }
            set j [expr {$m + 2}]
        } elseif {$c eq "\["} {
            set j [Subst $text $m $end subs]
        } elseif {$c eq "\]"} {
            if {$nested} {
                set j $m
                break
            }
            set j [expr {$m + 1}]
        } else {
            set j $m
            break
        }
    }
    if {$j > $end} {
        set j $end
    }
    set i $j
}

# Parses the command substitution whose "[" is at offset m; appends its
# commands to subsVar and returns the offset after the "]".
proc ::tclparse::Subst {text m end subsVar} {
    upvar 1 $subsVar subs
    lassign [Script $text [expr {$m + 1}] $end 1] cmds k
    lappend subs $cmds
    if {$k >= $end || [string index $text $k] ne "\]"} {
        Error $m [expr {$m + 1}] "missing close-bracket"
        return $end
    }
    return [expr {$k + 1}]
}

proc ::tclparse::LiteralValue {raw subs} {
    if {[llength $subs] || [regexp {\$[A-Za-z0-9_:\{]} $raw]} {
        return {0 {}}
    }
    if {[string first \\ $raw] < 0} {
        return [list 1 $raw]
    }
    if {[catch {subst -nocommands -novariables $raw} value]} {
        return {0 {}}
    }
    return [list 1 $value]
}

# Command substitutions inside an expression (braced if/while/expr words).
# Returns a list of command lists.
proc ::tclparse::ExprSubs {text cs ce} {
    set subs {}
    set j $cs
    while {[regexp -start $j -indices {[\\\[]} $text m]} {
        set m [lindex $m 0]
        if {$m >= $ce} {
            break
        }
        if {[string index $text $m] eq "\\"} {
            set j [expr {$m + 2}]
            continue
        }
        set j [Subst $text $m $ce subs]
    }
    return $subs
}

# The elements of a Tcl list held in text[cs, ce), as word dicts.
proc ::tclparse::ListWords {text cs ce} {
    variable quiet
    set saved $quiet
    set quiet 1
    set words {}
    set i $cs
    while 1 {
        while {$i < $ce && [string index $text $i] in {" " "\t" "\r" "\n" "\f" "\v"}} {
            incr i
        }
        if {$i >= $ce} {
            break
        }
        set w [Word $text i $ce 0]
        lappend words $w
        if {[dict get $w end] <= [dict get $w start]} {
            incr i
        }
    }
    set quiet $saved
    return $words
}
