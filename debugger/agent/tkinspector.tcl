# Tcl/Tk debug agent: Tk inspector.
#
# Part of debugger/agent.tcl, which sources the files of debugger/agent/ in
# order (see "Modules" there) into the ::tcldbg namespace.

# ---------------------------------------------------------------- Tk inspector
#
# Widget tree of the running program, for the Tk Inspector view: the widgets
# of the agent's interpreter (the program's) and of every interpreter the
# program created that has Tk (safe or not). Requests come while the program
# is stopped, or while it runs Tk's event loop (or at a command limit check).
# The code that reads the widgets runs in the widget's interpreter as an
# `apply` lambda: nothing is defined there. busy (see onErrorInfo) keeps the
# agent's traces off for it: no breakpoint, data breakpoint or error stop.

# Overlay windows drawn around the highlighted widget; never shown in the tree.
set ::tcldbg::tkHlPattern {.__tcldbgHl*}

# Widgets of an interpreter, breadth first, at most `max`: a list of
# {path parent class manager mapped}, then the number left out.
set ::tcldbg::tkTreeLambda {{max skip} {
    if {[info commands ::winfo] eq "" || [catch {winfo exists .} ok] || !$ok} {
        return [list {} 0]
    }
    set out {}
    set queue [list .]
    set i 0
    while {$i < [llength $queue] && [llength $out] < $max} {
        set w [lindex $queue $i]
        incr i
        if {[string match $skip $w] || [catch {
            set row [list $w [winfo parent $w] [winfo class $w] [winfo manager $w] [winfo ismapped $w]]
            set kids [winfo children $w]
        }]} {
            continue
        }
        lappend out $row
        lappend queue {*}$kids
    }
    return [list $out [expr {[llength $queue] - $i}]]
}}

# Details of one widget: options ({name dbName dbClass default value}), class,
# manager, manager options, geometry {rootx rooty width height}, mapped,
# viewable, bindtags, bindings {event script ...}, ttk state.
set ::tcldbg::tkInfoLambda {{w} {
    if {[info commands ::winfo] eq "" || ![winfo exists $w]} {
        error "widget $w no longer exists"
    }
    set opts {}
    if {[catch {$w configure} all]} {
        set opts [list [list {} {} {} {} $all]]
    } else {
        foreach o $all {
            # Synonyms (-bd -> -borderwidth) have two elements.
            if {[llength $o] == 5} {
                lappend opts $o
            }
        }
    }
    set m [winfo manager $w]
    set minfo {}
    switch -- $m {
        pack - grid - place { catch {$m info $w} minfo }
        wm {
            catch {list -geometry [wm geometry $w] -title [wm title $w] -state [wm state $w]} minfo
        }
    }
    set binds {}
    foreach ev [bind $w] {
        lappend binds $ev [bind $w $ev]
    }
    # Ttk widgets: their state flags (other widgets have no `state`).
    if {[catch {$w state} state]} {
        set state {}
    }
    list $opts [winfo class $w] $m $minfo \
        [list [winfo rootx $w] [winfo rooty $w] [winfo width $w] [winfo height $w]] \
        [winfo ismapped $w] [winfo viewable $w] [bindtags $w] $binds $state
}}

# Draws a red frame (four overlay windows) and a label around widget `w` for
# `ms` milliseconds; w "" removes it. 1 when shown, 0 when `w` is not on screen.
set ::tcldbg::tkHighlightLambda {{w ms} {
    set clear {foreach s {n s e w t} {catch {destroy .__tcldbgHl$s}}}
    foreach id [after info] {
        if {[lindex [after info $id] 0] eq $clear} {
            after cancel $id
        }
    }
    eval $clear
    if {$w eq "" || [info commands ::winfo] eq "" || ![winfo exists $w] || ![winfo viewable $w]} {
        return 0
    }
    set x [winfo rootx $w]
    set y [winfo rooty $w]
    set ww [winfo width $w]
    set wh [winfo height $w]
    set b 3
    set color #e51400
    set parts [list \
        n [expr {$x - $b}] [expr {$y - $b}] [expr {$ww + 2 * $b}] $b \
        s [expr {$x - $b}] [expr {$y + $wh}] [expr {$ww + 2 * $b}] $b \
        w [expr {$x - $b}] $y $b $wh \
        e [expr {$x + $ww}] $y $b $wh]
    foreach {s px py pw ph} $parts {
        set t .__tcldbgHl$s
        ::toplevel $t -class TclDbgHighlight -background $color -borderwidth 0 -highlightthickness 0 -width $pw -height $ph
        bindtags $t [list $t]
        wm overrideredirect $t 1
        catch {wm attributes $t -topmost 1}
        wm geometry $t ${pw}x${ph}+$px+$py
    }
    set t .__tcldbgHlt
    ::toplevel $t -class TclDbgHighlight -background $color -borderwidth 0 -highlightthickness 0
    bindtags $t [list $t]
    wm overrideredirect $t 1
    catch {wm attributes $t -topmost 1}
    ::label $t.l -text "$w  [winfo class $w]  ${ww}x$wh" -background $color -foreground white -padx 4 -pady 1 -borderwidth 0
    bindtags $t.l [list $t.l]
    ::pack $t.l
    # Above the frame, or below it at the top of the screen.
    set ty [expr {$y - $b - 20}]
    if {$ty < 0} {
        set ty [expr {$y + $wh + $b}]
    }
    wm geometry $t +[expr {$x - $b}]+$ty
    after $ms $clear
    return 1
}}

# Runs a lambda of the inspector in interpreter `interp` (a path relative to
# the agent's, "" for the agent's own).
proc ::tcldbg::tkEval {interp lambda args} {
    variable busy
    set was $busy
    set busy 1
    try {
        if {$interp eq ""} {
            return [uplevel #0 [list apply $lambda {*}$args]]
        }
        return [interp eval $interp [list apply $lambda {*}$args]]
    } finally {
        set busy $was
    }
}

# Interpreters with Tk: the agent's own ("") and those the program created.
proc ::tcldbg::tkInterps {} {
    set out {}
    set todo [list {}]
    while {[llength $todo]} {
        set todo [lassign $todo i]
        if {![catch {interp eval $i {info commands ::winfo}} has] && $has ne ""} {
            lappend out $i
        }
        if {![catch {interp slaves $i} kids]} {
            foreach k $kids {
                lappend todo [concat $i [list $k]]
            }
        }
    }
    return $out
}

proc ::tcldbg::tkTree {max} {
    set out {}
    set left $max
    foreach i [tkInterps] {
        if {[catch {tkEval $i $::tcldbg::tkTreeLambda $left $::tcldbg::tkHlPattern} r]} {
            continue
        }
        lassign $r rows more
        set ws {}
        foreach row $rows {
            lassign $row p parent c m v
            lappend ws [jobj path s $p parent s $parent class s $c manager s $m mapped b $v]
        }
        set left [expr {$left - [llength $rows]}]
        lappend out [jobj interp s $i widgets r [jarr $ws] truncated n $more]
    }
    return [jobj interps r [jarr $out] tk b [expr {[llength $out] > 0}]]
}

proc ::tcldbg::tkInfo {interp w} {
    lassign [tkEval $interp $::tcldbg::tkInfoLambda $w] opts class m minfo geom mapped viewable tags binds state
    set os {}
    foreach o $opts {
        lassign $o name db dbClass def value
        lappend os [jobj name s $name dbName s $db dbClass s $dbClass default s [preview $def] value s [preview $value]]
    }
    set mi {}
    foreach {k v} $minfo {
        lappend mi [jobj name s $k value s $v]
    }
    set bs {}
    foreach {ev script} $binds {
        lappend bs [jobj event s $ev script s [preview $script]]
    }
    lassign $geom x y wd ht
    return [jobj class s $class options r [jarr $os] manager s $m managerInfo r [jarr $mi] \
        x n $x y n $y width n $wd height n $ht mapped b $mapped viewable b $viewable \
        bindtags s $tags bindings r [jarr $bs] state s $state]
}

# Highlight requested while the program is stopped: Tk draws nothing until
# it runs its event loop again, so it is drawn when the program resumes.
set ::tcldbg::tkHlPending {}

proc ::tcldbg::tkHighlight {interp w} {
    variable stopped
    if {$stopped} {
        set ::tcldbg::tkHlPending [list $interp $w]
        if {$w eq ""} {
            return [jobj shown b 0 pending b 0]
        }
        set ok [tkEval $interp {{w} {expr {[info commands ::winfo] ne "" && [winfo exists $w] && [winfo viewable $w]}}} $w]
        return [jobj shown b 0 pending b $ok]
    }
    set ::tcldbg::tkHlPending {}
    return [jobj shown b [tkEval $interp $::tcldbg::tkHighlightLambda $w 3000] pending b 0]
}

proc ::tcldbg::tkResumed {} {
    if {[llength $::tcldbg::tkHlPending]} {
        lassign $::tcldbg::tkHlPending interp w
        set ::tcldbg::tkHlPending {}
        catch {tkEval $interp $::tcldbg::tkHighlightLambda $w 3000}
    }
}

proc ::tcldbg::tkConfigure {interp w option value} {
    set v [tkEval $interp {{w option value} {
        $w configure $option $value
        $w cget $option
    }} $w $option $value]
    return [jobj value s [preview $v]]
}
