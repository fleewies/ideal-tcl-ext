# Tcl/Tk debug agent: TclOO methods and calibration.
#
# Part of debugger/agent.tcl, which sources the files of debugger/agent/ in
# order (see "Modules" there) into the ::tcldbg namespace.

# ---------------------------------------------------------------- TclOO methods
#
# A method is not a command: it cannot carry an `enterstep` trace. So for a
# class with a breakpoint in one of its methods, the agent adds a filter
# method (TclDbgArm, not exported) to the class: called around every method
# call on its objects, it turns the global trace on while a method with a
# breakpoint runs, and off when it returns. The filter runs as ordinary code
# (not in a trace callback), so it can do both cleanly; `next` keeps
# `upvar`, `uplevel` and `info level` as without the filter. Methods are
# found when they are defined, by a `leave` trace on ::oo::define::method.
# A constructor runs inside a command of its class (`C new`, `C create`): the
# class with a breakpoint in it, and those that inherit it, carry a step trace
# as procs do (see syncCtors). Destructors and the methods of an object use
# the global trace.

# meths(<fileKey>): list of {start end classes method body} of the methods
# defined in that file. bpMethod(<class>,<method>): the method holds a breakpoint.
# ooDepth: running methods with a breakpoint.
# methAt(<class|object>,<owner>,<method>): where the body of a method whose
# frames have no file is (see methodAt); methBody(<method>,<body>): the same,
# by its text. unplaced: methods defined by a text without a file.
# ctorAt(<class>): {fileKey start end} of its constructor. ctorBp: the classes
# with a breakpoint in it; ctorTraced: the classes that carry the step trace.
# bpWide: a breakpoint is in a filter or an `unknown` method, which run for
# calls of other names.
namespace eval ::tcldbg {
    foreach v {methAt methBody methMiss unplaced mapOf ctorAt} {
        variable $v
        array set $v {}
    }
    unset v
    variable ctorBp {}
    variable ctorTraced {}
    variable bpWide 0
    variable meths
    array set meths {}
    variable bpMethod
    array set bpMethod {}
    variable bpName
    array set bpName {}
    variable ooDepth 0
}

# All classes (instances of oo::class and of its subclasses).
proc ::tcldbg::allClasses {} {
    set out {}
    set metas [list ::oo::class]
    while {[llength $metas]} {
        set metas [lassign $metas m]
        lappend out {*}[info class instances $m]
        lappend metas {*}[info class subclasses $m]
    }
    return [lsort -unique $out]
}

# Class or object whose definition script runs (`enter` / `leave` traces on
# ::oo::define and ::oo::objdefine; `oo::class create` runs ::oo::define too).
namespace eval ::tcldbg {
    variable defCtx {}
}

proc ::tcldbg::onDefine {cmd args} {
    variable defCtx
    variable bpMethod
    if {[lindex $args end] eq "enter"} {
        lappend defCtx [uplevel 1 [list namespace which -command [lindex $cmd 1]]]
        return
    }
    set cls [lindex $defCtx end]
    set defCtx [lrange $defCtx 0 end-1]
    if {[llength $::tcldbg::ctorBp]} {
        # Its superclasses or mixins may have changed.
        catch syncCtors
    }
    if {[array size bpMethod] && $cls ne "" && [info object isa class $cls]} {
        # Its filters may have changed.
        armClass $cls
        foreach f [info class filters $cls] {
            if {[info exists ::tcldbg::bpName($f)]} {
                set ::tcldbg::bpWide 1
            }
        }
    }
}

# `leave` trace on the commands that define a method (kind `class` or
# `object`), a constructor or a destructor.
proc ::tcldbg::onMethod {kind cmd code result op} {
    if {$::tcldbg::hotSkip || $code != 0} {
        return
    }
    # (An error here would be one of the program's class definition.)
    catch {defineMethod $kind $cmd}
}

proc ::tcldbg::defineMethod {kind cmd} {
    variable meths
    variable methAt
    variable methBody
    switch -glob -- [lindex $cmd 0] {
        *constructor { set name <constructor> }
        *destructor { set name <destructor> }
        default { set name [lindex $cmd end-2] }
    }
    set body [lindex $cmd end]
    set owner [lindex $::tcldbg::defCtx end]
    # The frame of the command: below the one of the trace callback. (Not at
    # a fixed place: `if` and `catch` add frames when Tcl does not compile
    # them inline, as it does while a step trace is on.)
    for {set i [info frame]} {$i > 1} {incr i -1} {
        set d [dict merge {cmd {}} [info frame $i]]
        if {[dict get $d type] eq "eval" && [string match {::tcldbg::onMethod *} [dict get $d cmd]]} {
            break
        }
    }
    incr i -1
    set d [dict merge {cmd {}} [info frame $i]]
    set direct [expr {[dict exists $d file] && [dict exists $d line]}]
    if {$direct && [dict exists $::tcldbg::agentKeys [fileKey [dict get $d file]]]} {
        return
    }
    array unset ::tcldbg::methMiss
    unset -nocomplain methAt($kind,$owner,$name) ::tcldbg::unplaced($kind,$owner,$name)
    set file {}
    if {$direct && ([string first $body [dict get $d cmd]] >= 0
            || [string first $body [lindex [mapLines [dict get $d cmd]] 0]] >= 0)} {
        set file [realFile [dict get $d file]]
        set start [dict get $d line]
        set end [expr {$start + [regexp -all \n [dict get $d cmd]]}]
        set at [list $file $start [dict get $d cmd] {} $body]
    } elseif {![precompiled [info script]]} {
        # The body comes from a variable (a helper proc, `uplevel` of a
        # script, ...): its text is in the command of a frame below.
        for {set j [expr {$i - 1}]} {$j > 0} {incr j -1} {
            set f [dict merge {cmd {}} [info frame $j]]
            if {![dict exists $f file] || ![dict exists $f line]
                    || [dict exists $::tcldbg::agentKeys [fileKey [dict get $f file]]]} {
                continue
            }
            set lines [bodyLines [mapLines [dict get $f cmd]] $name $body]
            if {[llength $lines]} {
                set file [realFile [dict get $f file]]
                set at [list $file [dict get $f line] [dict get $f cmd] $name $body]
                set start [expr {[dict get $f line] + [lindex $lines 0]}]
                set end [expr {[dict get $f line] + [lindex $lines end]}]
                break
            }
        }
    }
    if {$file eq "" && $direct} {
        # A computed body: the lines of the command.
        set file [realFile [dict get $d file]]
        set start [dict get $d line]
        set end [expr {$start + [regexp -all \n [dict get $d cmd]]}]
        set at {}
    }
    if {$file eq ""} {
        # The text of a file read and evaluated: Tcl knows no file.
        if {[array size ::tcldbg::unplaced] > 20000} {
            array unset ::tcldbg::unplaced
        }
        set ::tcldbg::unplaced($kind,$owner,$name) [list $kind $owner $name $body]
        set keys [array names ::tcldbg::bpFiles]
        set k [fileKey [info script]]
        if {$k in $keys} {
            set keys [linsert $keys 0 $k]
        }
        foreach key $keys {
            if {[placeMethod $key $kind $owner $name $body]} {
                return
            }
        }
        return
    }
    if {[llength $at] && [keyOf $file] ne ""} {
        # Tcl gives the text of a command inside braces without its
        # backslash-newlines: the lines are those of the file.
        set mapped [mapFile [fileKey $file] $file]
        if {[llength [lindex $mapped 1]]} {
            set lines [bodyLines $mapped {} $body [lindex $at 1]]
            if {[llength $lines]} {
                set end [expr {[lindex $lines end] + 1}]
                if {!$direct || [lindex $at 3] ne ""} {
                    set start [expr {[lindex $lines 0] + 1}]
                }
            }
        }
    }
    if {[llength $at]} {
        # (Tcl gives the file in the frames of most methods, not in those of
        # their copies.)
        if {[array size methAt] > 20000} {
            array unset methAt
            array unset methBody
        }
        set methAt($kind,$owner,$name) $at
        set methBody($name,$body) $at
    }
    if {$kind eq "class" && $name ni {<constructor> <destructor>}} {
        addMethod $file $start $end $name $body
    } elseif {$kind eq "class" && $name eq "<constructor>"} {
        addCtor $file $start $end $owner
    }
}

# Records the constructor of a class, for its breakpoints.
proc ::tcldbg::addCtor {file start end cls} {
    set cls [namespace origin $cls]
    set key [fileKey $file]
    set ::tcldbg::ctorAt($cls) [list $key $start $end]
    if {[hasBp $key $start $end] || $cls in $::tcldbg::ctorBp} {
        syncCtors
    }
}

# Puts the step trace on the classes whose constructor holds a breakpoint
# and on those that inherit it (superclass, mixin), and removes it from the
# others. Returns 1 when a class gained a breakpoint.
proc ::tcldbg::syncCtors {} {
    variable ctorAt
    variable ctorBp
    variable ctorTraced
    set old $ctorBp
    set ctorBp {}
    foreach {cls at} [array get ctorAt] {
        if {[hasBp {*}$at]} {
            if {[info object isa object $cls] && [info object isa class $cls]} {
                lappend ctorBp $cls
            } else {
                unset ctorAt($cls)
            }
        }
    }
    set want {}
    if {[llength $ctorBp]} {
        foreach cls [allClasses] {
            foreach p [concat [info class superclasses $cls] [info class mixins $cls]] {
                dict lappend heirs $p $cls
            }
        }
        set todo $ctorBp
        while {[llength $todo]} {
            set todo [lassign $todo cls]
            if {![dict exists $want $cls]} {
                dict set want $cls 1
                if {[info exists heirs] && [dict exists $heirs $cls]} {
                    lappend todo {*}[dict get $heirs $cls]
                }
            }
        }
    }
    set trace {enterstep ::tcldbg::stepProc}
    foreach cls $ctorTraced {
        if {![dict exists $want $cls]} {
            dropTrace $cls ::tcldbg::stepProc
        }
    }
    set ctorTraced [dict keys $want]
    foreach cls $ctorTraced {
        if {$trace ni [trace info execution $cls]
                || [dict exists $::tcldbg::lateDrops [list $cls ::tcldbg::stepProc]]} {
            keepTrace $cls ::tcldbg::stepProc
        }
    }
    foreach cls $ctorBp {
        if {$cls ni $old} {
            return 1
        }
    }
    return 0
}

# Records a class method defined at these lines, for its breakpoints.
proc ::tcldbg::addMethod {file start end name body} {
    variable meths
    set key [fileKey $file]
    set ::tcldbg::keyFile($key) $file
    # (The search first: rebuilding the list for each method of a big file
    # is slow.)
    if {[info exists meths($key)] && [lsearch -integer -index 0 $meths($key) $start] >= 0} {
        set list {}
        foreach m $meths($key) {
            if {[lrange $m 0 1] ne [list $start $end]} {
                lappend list $m
            }
        }
        set meths($key) $list
    }
    # Its class is found when it gets a breakpoint (see syncMethod).
    lappend meths($key) [list $start $end {} $name $body]
    syncMethod $key $start $end {} $name $body
}

# Looks for a method defined by a text without a file in file `key`, which
# holds breakpoints. 1 when it is there.
proc ::tcldbg::placeMethod {key kind owner name body} {
    if {![info exists ::tcldbg::keyFile($key)]} {
        return 0
    }
    set file $::tcldbg::keyFile($key)
    set lines [bodyLines [mapFile $key $file] $name $body]
    if {![llength $lines]} {
        return 0
    }
    unset -nocomplain ::tcldbg::unplaced($kind,$owner,$name)
    array unset ::tcldbg::methMiss
    set at [list $file 1 [lmap l $lines {expr {$l + 1}}]]
    set ::tcldbg::methAt($kind,$owner,$name) $at
    set ::tcldbg::methBody($name,$body) $at
    if {$kind eq "class" && $name ni {<constructor> <destructor>}} {
        addMethod $file [expr {[lindex $lines 0] + 1}] [expr {[lindex $lines end] + 1}] $name $body
    } elseif {$kind eq "class" && $name eq "<constructor>"} {
        addCtor $file [expr {[lindex $lines 0] + 1}] [expr {[lindex $lines end] + 1}] $owner
    }
    return 1
}

# A text as Tcl keeps it in a braced word (a backslash-newline becomes a
# space), and the line (from 0) in the text of each of its lines.
proc ::tcldbg::mapLines {text} {
    if {[string first \\\n $text] < 0} {
        return [list $text {}]
    }
    set out {}
    set map 0
    set n 0
    set join 0
    foreach l [split $text \n] {
        if {$join} {
            append out " " [string trimleft $l " \t"]
        } elseif {$n} {
            append out \n $l
            lappend map $n
        } else {
            set out $l
        }
        incr n
        set join [regexp {(^|[^\\])(\\\\)*\\$} $l]
        if {$join} {
            set out [string range $out 0 end-1]
        }
    }
    return [list $out $map]
}

# Lines (from 0) of a method's body in a text (see mapLines), from the one
# of its opening brace, or {}. The body is the braced one that follows the
# method's name ({}: the last one of the text, or the first one from line
# `first`, from 1).
proc ::tcldbg::bodyLines {mapped name body {first 0}} {
    lassign $mapped text map starts
    set at -1
    if {$first} {
        set n [expr {[llength $map] ? [lsearch -integer -sorted -bisect $map [expr {$first - 1}]] : $first - 1}]
        set from [lindex $mapped 2 $n]
        if {$from ne ""} {
            set at [string first \{$body\} $text $from]
        }
    } elseif {$name eq ""} {
        set at [string last \{$body\} $text]
    } elseif {[string trim $body] ne ""} {
        set name [string trim $name <>]
        set from 0
        while {[set p [string first \{$body\} $text $from]] >= 0} {
            set bol [expr {[string last \n $text $p] + 1}]
            if {$name in [split [string map {\{ " " \} " " \t " " \" " "} [string range $text $bol $p-1]]]} {
                set at $p
                break
            }
            set from [expr {$p + 1}]
        }
    }
    if {$at < 0} {
        return {}
    }
    if {[llength $starts]} {
        # (Counting the lines from the start of a big file for each of its
        # methods takes seconds.)
        set first [lsearch -integer -sorted -bisect $starts $at]
    } else {
        set first [regexp -all \n [string range $text 0 $at-1]]
    }
    set out {}
    for {set i 0; set n [regexp -all \n $body]} {$i <= $n} {incr i} {
        set l [expr {$first + $i}]
        lappend out [expr {[llength $map] ? [lindex $map $l] : $l}]
    }
    if {[llength $map] && [llength $out] > 1} {
        # (The brace is at the end of a line that may be continued.)
        lset out 0 [expr {[lindex $out 1] - 1}]
    }
    return $out
}

# {file line} of a command in a method, constructor or destructor whose
# frame has no file (always so in constructors and destructors), or {}.
proc ::tcldbg::methodAt {d} {
    variable methAt
    variable methBody
    variable methMiss
    if {![dict exists $d method] || ![dict exists $d line]} {
        return {}
    }
    set name [dict get $d method]
    if {[dict exists $d class]} {
        set kind class
    } elseif {[dict exists $d object]} {
        set kind object
    } else {
        return {}
    }
    set owner [dict get $d $kind]
    set id $kind,$owner,$name
    if {![info exists methAt($id)]} {
        if {[info exists methMiss($id)]} {
            return {}
        }
        # Renamed or copied (oo::copy): found by its body.
        if {[catch {
            switch -- $name {
                <constructor> { set body [lindex [info class constructor $owner] 1] }
                <destructor> { set body [info class destructor $owner] }
                default { set body [lindex [info $kind definition $owner $name] 1] }
            }
        }] || ![info exists methBody($name,$body)]} {
            set methMiss($id) 1
            return {}
        }
        set methAt($id) $methBody($name,$body)
    }
    if {[llength $methAt($id)] == 5} {
        # {file line command name body}: located on first use.
        lassign $methAt($id) file start cmd mname body
        # In the file first: Tcl gives the text of a command inside braces
        # without its backslash-newlines.
        set lines [bodyLines [mapFile [fileKey $file] $file] {} $body $start]
        if {[llength $lines]} {
            set start 1
        } else {
            set lines [bodyLines [mapLines $cmd] $mname $body]
        }
        set methAt($id) [list $file 1 [lmap l $lines {expr {$l + $start}}]]
    }
    lassign $methAt($id) file - lines
    if {![llength $lines]} {
        return {}
    }
    set n [dict get $d line]
    set line [lindex $lines $n-1]
    set raw [expr {[lindex $lines 0] + $n - 1}]
    if {$line ne $raw} {
        # Tcl counts the lines of the file, or those of the body (without its
        # backslash-newlines) when it did not read it from a file.
        set all [linesOf [fileKey $file] $file]
        set cmd [dict get $d cmd]
        if {$line eq "" || [startsAt $cmd [lindex $all $raw-1]]
                || ![startsAt $cmd [lindex $all $line-1]]} {
            set line $raw
        }
    }
    return [list $file $line]
}

# 1 when the first line of a command is on this line of a file.
proc ::tcldbg::startsAt {cmd text} {
    set cmd [regsub -all {\s+} [string trim [lindex [split $cmd \n] 0]] " "]
    set text [regsub -all {\s+} [string trim [string trimright $text \\]] " "]
    return [expr {$text ne "" && ([string first $cmd $text] >= 0 || [string first $text $cmd] == 0)}]
}

# mapLines of a file (kept).
proc ::tcldbg::mapFile {key file} {
    variable mapOf
    if {![info exists mapOf($key)]} {
        set mapped [mapLines [join [linesOf $key $file] \n]]
        # And where each line starts in the text.
        set at 0
        lappend mapped [lmap l [split [lindex $mapped 0] \n] {
            set from $at
            incr at [expr {[string length $l] + 1}]
            set from
        }]
        set mapOf($key) $mapped
    }
    return $mapOf($key)
}

# `leave` trace on ::oo::define::renamemethod: the new name holds the
# breakpoints of the method.
proc ::tcldbg::onRename {cmd code result op} {
    variable meths
    if {$code != 0} {
        return
    }
    catch {
        lassign [lrange $cmd end-1 end] from to
        set cls [lindex $::tcldbg::defCtx end]
        set body [lindex [info class definition $cls $to] 1]
        foreach key [array names meths] {
            foreach m $meths($key) {
                lassign $m start end - name mbody
                if {$name eq $from && $mbody eq $body} {
                    set new [list $start $end {} $to $body]
                    lappend meths($key) $new
                    syncMethod $key {*}$new
                    break
                }
            }
        }
        foreach k [array names ::tcldbg::methAt class,$cls,$from] {
            set ::tcldbg::methAt(class,$cls,$to) $::tcldbg::methAt($k)
        }
    }
}

# `leave` trace on ::oo::copy: the copy of a class has the same methods, at
# the same lines.
proc ::tcldbg::onCopy {cmd code result op} {
    variable meths
    if {$code != 0 || ![info object isa class $result]} {
        return
    }
    catch {
        foreach key [array names meths] {
            set list $meths($key)
            set meths($key) [lmap m $list {lreplace $m 2 2 {}}]
            foreach m $meths($key) {
                syncMethod $key {*}$m
            }
        }
        set from [uplevel 1 [list namespace origin [lindex $cmd 1]]]
        if {[info exists ::tcldbg::ctorAt($from)]} {
            set ::tcldbg::ctorAt($result) $::tcldbg::ctorAt($from)
            syncCtors
        }
    }
}

# Marks a method as holding a breakpoint or not, and adds or removes the
# filter of its class. Returns 1 when the method gained a breakpoint.
# `classes`: the classes that define it, found here the first time.
proc ::tcldbg::syncMethod {key start end classes name body} {
    variable bpMethod
    variable meths
    set want [hasBp $key $start $end]
    if {$want && ![llength $classes]} {
        # The classes that define this method with this body.
        foreach cls [allClasses] {
            # (Built-in and forwarded methods have no definition.)
            if {$cls ni {::oo::object ::oo::class ::oo::Slot} && $name in [info class methods $cls -private]
                    && ![catch {info class definition $cls $name} def] && [lindex $def end] eq $body} {
                lappend classes $cls
            }
        }
        set i 0
        foreach m $meths($key) {
            if {[lindex $m 0] == $start && [lindex $m 3] eq $name} {
                lset meths($key) $i 2 $classes
            }
            incr i
        }
    }
    set gained 0
    foreach cls $classes {
        if {![info object isa class $cls]} {
            continue
        }
        if {$want} {
            if {![info exists bpMethod($cls,$name)]} {
                set gained 1
            }
            set bpMethod($cls,$name) 1
        } else {
            unset -nocomplain bpMethod($cls,$name)
        }
        armClass $cls
    }
    # Method names with a breakpoint in some class (fast test in the filter).
    variable bpName
    array unset bpName
    foreach k [array names bpMethod] {
        set bpName([lindex [split $k ,] end]) 1
    }
    if {$gained} {
        set ::tcldbg::bpWide [info exists bpName(unknown)]
        foreach cls [allClasses] {
            foreach f [info class filters $cls] {
                if {[info exists bpName($f)]} {
                    set ::tcldbg::bpWide 1
                }
            }
        }
    }
    return $gained
}

# Adds the filter to a class with breakpoints in its methods, or removes it.
proc ::tcldbg::armClass {cls} {
    variable bpMethod
    set filters [info class filters $cls]
    set any 0
    foreach k [array names bpMethod] {
        if {[string equal -length [string length $cls,] $cls, $k]} {
            set any 1
            break
        }
    }
    if {$any} {
        if {"TclDbgArm" ni $filters} {
            oo::define $cls method TclDbgArm args {
                if {($::tcldbg::bpWide || [info exists ::tcldbg::bpName([lindex [self target] 1])])
                        && [::tcldbg::chainHasBp [self call]]} {
                    ::tcldbg::ooEnter
                    try {
                        next {*}$args
                    } finally {
                        ::tcldbg::ooLeave
                    }
                } else {
                    next {*}$args
                }
            }
            # First: it also runs around the filters of the class.
            oo::define $cls filter -set TclDbgArm {*}$filters
        }
    } elseif {"TclDbgArm" in $filters} {
        oo::define $cls filter -set {*}[lsearch -all -inline -not -exact $filters TclDbgArm]
        oo::define $cls deletemethod TclDbgArm
    }
}

# The call chain of a method call (`self call` in the filter) holds a method
# with a breakpoint: the method of the target class, or one that it reaches
# with `next` (superclass, mixin), whose calls do not go through the filter
# again; or a filter or the `unknown` method.
proc ::tcldbg::chainHasBp {call} {
    variable bpMethod
    foreach c [lindex $call 0] {
        lassign $c type n cls
        if {[info exists bpMethod($cls,$n)]} {
            return 1
        }
    }
    return 0
}

proc ::tcldbg::ooEnter {} {
    variable ooDepth
    variable ooLevels
    incr ooDepth
    # Level of the method (the filter runs at the level of the method).
    lappend ooLevels [expr {[info level] - 1}]
    # Also inside a call that Step Over / Step Out runs untraced: as with
    # Continue, the method's own commands are traced, for its breakpoints,
    # and the calls it makes run untraced (see step).
    arm
}

proc ::tcldbg::ooLeave {} {
    variable ooDepth
    variable ooLevels
    variable stopped
    incr ooDepth -1
    set ooLevels [lrange $ooLevels 0 end-1]
    if {$stopped} {
        return
    }
    if {!$ooDepth} {
        updateArm
    } elseif {$::tcldbg::mode in {next stepOut}} {
        # Back in a method with a breakpoint that a call stepped over
        # reached: its own commands are traced again.
        arm
    }
}

# Breakpoints of a file changed: update its proc traces and the global trace.
proc ::tcldbg::refreshFile {key file} {
    variable bpFiles
    variable globalBp
    variable procs
    variable sticky
    variable stopped
    variable resume
    set n 0
    if {[info exists bpFiles($key)]} {
        if {![info exists ::tcldbg::itclScanned($key)]} {
            scanItclFile $key $file
        }
        set ranges [staticProcsOf $key $file]
        foreach line $bpFiles($key) {
            set inProc 0
            foreach r $ranges {
                if {$line > [lindex $r 0] && $line <= [lindex $r 1]} {
                    set inProc 1
                    break
                }
            }
            foreach r $::tcldbg::staticGlobal($key) {
                if {$line > [lindex $r 0] && $line <= [lindex $r 1]} {
                    set inProc 0
                }
            }
            if {!$inProc} {
                incr n
            }
        }
    }
    set globalBp($key) $n
    set added {}
    if {[info exists procs($key)]} {
        foreach p $procs($key) {
            if {[syncProc $key {*}$p]} {
                lappend added [lindex $p 2]
            }
        }
    }
    variable meths
    if {[info exists bpFiles($key)]} {
        foreach k [array names ::tcldbg::unplaced] {
            placeMethod $key {*}$::tcldbg::unplaced($k)
        }
    }
    if {[info exists meths($key)]} {
        foreach m $meths($key) {
            if {[syncMethod $key {*}$m]} {
                # A method that is running now: its filter call is over.
                lappend added [lindex $m 3]
            }
        }
    }
    if {[syncCtors]} {
        lappend added <constructor>
    }
    if {$resume eq ""} {
        # Configuration phase: the program has not started.
        return
    }
    # A proc that is running now only gets its trace on its next call: trace
    # everything until the next stop.
    # ([info frame] also sees the procs below an event handler.)
    if {[llength $added]} {
        for {set i [info frame]} {$i > 0} {incr i -1} {
            set f [dict merge {cmd {}} [info frame $i]]
            if {([dict exists $f proc] && [dict get $f proc] in $added)
                    || ([dict exists $f method] && [dict get $f method] in $added)} {
                set sticky 1
                break
            }
        }
    }
    if {!$stopped} {
        updateArm
    }
}

# Calibration: records what step saw.
proc ::tcldbg::calibFrame {cmd d extra} {
    variable calib
    lappend calib $cmd $d
}

# Measures, on small traced procs, two values that depend on how Tcl nests
# frames and counts commands:
# - frameOff(0|1): the relative [info frame] number of the traced command
#   in step, when step is called by the trace (0) or by stepProc (1): one
#   below the number that finds the trace callback's eval frame.
# - dupGap: the [info cmdcount] gap that marks a repeated stepProc call for
#   the same command (see stepProc). The gap between the end of a call and
#   the test of the next one is fixed, and one more when a command ran in
#   between: tries gaps on two nested proc traces until each command is seen
#   once.
proc ::tcldbg::calibrate {} {
    variable calib
    variable dupGap
    variable lastCC
    variable mode
    variable frameOff
    variable light
    set saved $mode
    set mode calibrate
    set light 0
    proc ::tcldbg::calibProc {} { set a 1 }
    foreach extra {0 1} callback {::tcldbg::step ::tcldbg::stepProc} default {-3 -5} {
        trace add execution ::tcldbg::calibProc enterstep $callback
        set found 0
        for {set off 1} {$off <= 12} {incr off} {
            set frameOff($extra) -$off
            set calib {}
            set lastCC -1000000
            set dupGap -1000000
            ::tcldbg::calibProc
            set d [lindex $calib 1]
            if {[dict get $d type] eq "eval" && [string match "$callback *" [dict get $d cmd]]} {
                set found 1
                set frameOff($extra) [expr {-$off - 1}]
                break
            }
        }
        if {!$found} {
            set frameOff($extra) $default
        }
        trace remove execution ::tcldbg::calibProc enterstep $callback
    }
    rename ::tcldbg::calibProc {}

    proc ::tcldbg::calibInner {} { set a 1; set b 2; return }
    proc ::tcldbg::calibOuter {} { calibInner; set c 3; return }
    trace add execution ::tcldbg::calibInner enterstep ::tcldbg::stepProc
    trace add execution ::tcldbg::calibOuter enterstep ::tcldbg::stepProc
    set found -1
    for {set g 0} {$g <= 50} {incr g} {
        set dupGap $g
        set calib {}
        set lastCC -1000000
        calibOuter
        set seen {}
        foreach {c d} $calib {
            lappend seen $c
        }
        if {$seen eq {calibInner {set a 1} {set b 2} return {set c 3} return}} {
            set found $g
            break
        }
    }
    trace remove execution ::tcldbg::calibInner enterstep ::tcldbg::stepProc
    trace remove execution ::tcldbg::calibOuter enterstep ::tcldbg::stepProc
    rename ::tcldbg::calibInner {}
    rename ::tcldbg::calibOuter {}
    set mode $saved
    set calib {}
    set lastCC -1000000
    # -1: no filter (repeated calls then show as one more visit of the line).
    set dupGap $found
}
