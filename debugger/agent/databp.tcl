# Tcl/Tk debug agent: data breakpoints.
#
# Part of debugger/agent.tcl, which sources the files of debugger/agent/ in
# order (see "Modules" there) into the ::tcldbg namespace.

# ---------------------------------------------------------------- Data breakpoints
#
# A data breakpoint is a variable trace (read, write) on a variable or an
# array element: it fires wherever the program is, traced or not, so it
# costs nothing until the variable is used. Global and namespace variables
# are traced by their full name, and keep their breakpoints when they are
# unset; a local variable only while its proc runs.

# The variable `name` ("v" or "a(key)") seen from level `lvl`: the dataId
# of VS Code, a description, and 1 when the breakpoint can outlive the
# session.
proc ::tcldbg::dataInfo {lvl name} {
    variable dataLocal
    variable dataSeq
    set elem {}
    if {![regexp {^([^()]+)(?:\((.*)\))?$} $name -> base elem]} {
        error "not a variable name: $name"
    }
    set suffix [expr {[regexp {\(} $name] ? "($elem)" : ""}]
    if {$lvl > 0 && $base in [uplevel #$lvl {info locals}]} {
        set proc [lindex [info level $lvl] 0]
        set n [incr dataSeq]
        set dataLocal($n) [list $lvl $base$suffix $proc]
        return [jobj dataId s "local $n" description s "$base$suffix (local of $proc)" canPersist b 0]
    }
    set q [uplevel #$lvl [list namespace which -variable $base]]
    if {$q eq ""} {
        if {$lvl > 0} {
            error "$base is linked to a variable of another proc (upvar): set the breakpoint there"
        }
        set q ::[string trimleft $base :]
    }
    return [jobj dataId s $q$suffix description s $q$suffix canPersist b 1]
}

# Sets all the data breakpoints: specs {id access cond hitOp hitCount}.
# Returns one {verified message} object for each.
proc ::tcldbg::setDataBreakpoints {specs} {
    variable dataBp
    variable dataHits
    variable dataLocal
    array set want {}
    foreach spec $specs {
        lassign $spec id access cond hitOp hitCount
        set ops [dict get {read read write write readWrite {read write}} $access]
        set want($id) [list $ops $cond $hitOp $hitCount]
    }
    foreach id [array names dataBp] {
        if {![info exists want($id)] || [lrange $dataBp($id) 2 end] ne $want($id)} {
            dataUntrace $id
        }
    }
    set out {}
    foreach spec $specs {
        set id [lindex $spec 0]
        if {[info exists dataBp($id)]} {
            lappend out [jobj verified b 1]
            continue
        }
        lassign $want($id) ops cond hitOp hitCount
        if {[string match {local *} $id]} {
            set n [lindex $id 1]
            if {![info exists dataLocal($n)]} {
                lappend out [jobj verified b 0 message s "The proc of this local variable has returned."]
                continue
            }
            lassign $dataLocal($n) lvl name proc
            if {$lvl > [info level] || [lindex [info level $lvl] 0] ne $proc} {
                unset dataLocal($n)
                lappend out [jobj verified b 0 message s "The proc of this local variable has returned."]
                continue
            }
        } else {
            set lvl -1
            set name $id
        }
        set dataBp($id) [list $lvl $name $ops $cond $hitOp $hitCount]
        set dataHits($id) 0
        if {[catch {dataTrace $id} err]} {
            unset dataBp($id)
            lappend out [jobj verified b 0 message s $err]
        } else {
            lappend out [jobj verified b 1]
        }
    }
    return [jarr $out]
}

proc ::tcldbg::dataTrace {id {add add}} {
    lassign $::tcldbg::dataBp($id) lvl name ops
    set ops [concat $ops unset]
    if {$lvl < 0} {
        trace $add variable $name $ops [list ::tcldbg::onData $id]
    } else {
        uplevel #$lvl [list trace $add variable $name $ops [list ::tcldbg::onData $id]]
    }
}

proc ::tcldbg::dataUntrace {id} {
    variable dataBp
    catch {dataTrace $id remove}
    unset -nocomplain dataBp($id) ::tcldbg::dataHits($id)
}

# Variable trace of a data breakpoint.
proc ::tcldbg::onData {id n1 n2 op} {
    variable busy
    variable dataBp
    if {![info exists dataBp($id)]} {
        return
    }
    if {$op eq "unset"} {
        lassign $dataBp($id) lvl name
        if {$lvl < 0 && ($n2 eq "" || [string match *(* $name])} {
            # A global or namespace variable (or the element) is unset: its
            # breakpoint stays for when it is set again. (No longer when its
            # namespace is deleted.)
            catch {dataTrace $id}
        } elseif {$lvl >= 0 && ($n2 eq "" || [string match *(* $name])} {
            # The proc of a local variable returns.
            unset -nocomplain dataBp($id) ::tcldbg::dataHits($id)
        }
        return
    }
    if {$busy || $::tcldbg::stopped || $::tcldbg::exiting || $::tcldbg::resume eq ""} {
        return
    }
    set busy 1
    try {
        dataHit $id $n1 $n2 $op
    } finally {
        set busy 0
    }
}

proc ::tcldbg::dataHit {id n1 n2 op} {
    variable dataBp
    # The program's command that reads or writes the variable: the first
    # frame below this callback.
    set top [info frame]
    while {$top > 0} {
        set d [dict merge {cmd {}} [info frame $top]]
        incr top -1
        if {[dict get $d type] eq "eval" && [string match {::tcldbg::onData *} [dict get $d cmd]]} {
            break
        }
    }
    if {$top <= 0} {
        return
    }
    set d [dict merge {cmd {}} [info frame $top]]
    if {([dict exists $d proc] && [string match ::tcldbg::* [dict get $d proc]]
            && [dict get $d proc] ni {::tcldbg::main ::tcldbg::start})
            || [string match ::tcldbg::* [dict get $d cmd]]} {
        # The debugger's own use of the variable (top-level code runs in
        # the agent's main proc with `uplevel #0`).
        return
    }
    # Level of the code that uses the variable (this proc runs at the
    # level of the trace callback, one above it).
    set lvl [expr {[info level] - 2}]
    lassign $dataBp($id) - name - cond hitOp hitCount
    if {![hitTest $cond $hitOp $hitCount ::tcldbg::dataHits($id) $lvl $name]} {
        return
    }
    set what [expr {$n2 eq "" ? $n1 : "$n1\($n2)"}]
    if {[catch {uplevel 2 [list set $what]} value]} {
        set value ""
    }
    if {[string length $value] > 100} {
        set value "[string range $value 0 99]…"
    }
    set verb [expr {$op eq "read" ? "read" : "written"}]
    set text "$name $verb: $value"
    set stack [collectFrames $top $lvl]
    if {![llength $stack]} {
        # Read while Tcl substitutes the words of a top-level command, before
        # it has a frame for it: stop on the next command, that one.
        set ::tcldbg::dataPending [list description s "Data breakpoint: $text" text s $text]
        set ::tcldbg::mode stepIn
        arm
        return
    }
    set ::tcldbg::stopDepth 0
    stopWith {data breakpoint} $stack description s "Data breakpoint: $text" text s $text
}
