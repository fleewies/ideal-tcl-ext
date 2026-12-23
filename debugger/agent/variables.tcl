# Tcl/Tk debug agent: values, variables, evaluation and the call stack.
#
# Part of debugger/agent.tcl, which sources the files of debugger/agent/ in
# order (see "Modules" there) into the ::tcldbg namespace.

# ---------------------------------------------------------------- Variables

proc ::tcldbg::levelOf {frameId} {
    variable frames
    if {$frameId < 0 || $frameId >= [llength $frames]} {
        return 0
    }
    return [dict get [lindex $frames $frameId] level]
}

# Kind of a value, from its internal representation, without changing it:
# dict and list values can be expanded in the Variables view.
proc ::tcldbg::kindOf {value} {
    set rep [::tcl::unsupported::representation $value]
    if {[string match {value is a list *} $rep]} {
        return [expr {[llength $value] ? "list" : "scalar"}]
    }
    if {[string match {value is a dict *} $rep]} {
        return [expr {[::tcl::dict::size $value] ? "dict" : "scalar"}]
    }
    return scalar
}

# A string copy of a value: string commands on the copy do not shimmer the
# program's own dict / list objects.
proc ::tcldbg::display {value} {
    return [format %s $value]
}

# Values shown in the Variables view are cut after this many characters
# (a big value would make every stop slow): evaluate the variable in the
# Debug Console for the whole value.
set ::tcldbg::previewMax 2000

proc ::tcldbg::preview {value {kind ""}} {
    if {$kind eq ""} {
        set kind [kindOf $value]
    }
    # Small lists and dicts: their text at C speed, as before. Big ones: the
    # text of their first elements only (the text of a list of millions of
    # elements is never made).
    switch -- $kind {
        list {
            set n [llength $value]
            if {$n > $::tcldbg::bigValue} {
                return [cut [format %s [lrange $value 0 199]] 1 "$n elements"]
            }
        }
        dict {
            set n [::tcl::dict::size $value]
            if {$n > $::tcldbg::bigValue} {
                set parts {}
                set len 0
                ::tcl::dict::for {k v} $value {
                    if {$len > $::tcldbg::previewMax} {
                        break
                    }
                    set e [format %s [list $k $v]]
                    lappend parts $e
                    incr len [expr {[string length $e] + 1}]
                }
                return [cut [join $parts " "] 1 "$n keys"]
            }
        }
    }
    set s [format %s $value]
    if {[string length $s] <= $::tcldbg::previewMax} {
        return $s
    }
    return [cut $s 0 "[string length $s] characters"]
}

# Lists and dicts with more elements than this get a preview of their first
# elements only.
set ::tcldbg::bigValue 1000

# Cuts a preview at previewMax characters; `more`: the value goes on after s.
proc ::tcldbg::cut {s more what} {
    set max $::tcldbg::previewMax
    if {[string length $s] > $max} {
        return "[string range $s 0 $max-1]\u2026 ($what)"
    }
    if {$more} {
        return "$s \u2026 ($what)"
    }
    return $s
}

# Short text of a value, for the arguments shown in the call stack.
proc ::tcldbg::brief {value {max 40}} {
    set kind [kindOf $value]
    # (The text is cut at max characters: the first elements are enough.)
    if {$kind eq "list" && [llength $value] > 4} {
        set s "[format %s [lrange $value 0 3]] \u2026"
    } elseif {$kind eq "dict" && [::tcl::dict::size $value] > 20} {
        set s "dict([::tcl::dict::size $value])"
    } else {
        set s [format %s $value]
    }
    if {[string length $s] > $max} {
        set s "[string range $s 0 $max-1]\u2026"
    }
    if {$s eq "" || [regexp {[\s{}"]} $s]} {
        set s "{$s}"
    }
    return $s
}

proc ::tcldbg::valueJson {name value} {
    set kind [kindOf $value]
    set size 0
    switch -- $kind {
        dict { set size [::tcl::dict::size $value] }
        list { set size [llength $value] }
    }
    return [jobj name s $name value s [preview $value $kind] kind s $kind size n $size]
}

proc ::tcldbg::varJson {level name {shown ""}} {
    if {$shown eq ""} {
        set shown $name
    }
    if {[uplevel #$level [list array exists $name]]} {
        set n [uplevel #$level [list array size $name]]
        return [jobj name s $shown value s "array($n)" kind s array size n $n]
    }
    if {[catch {uplevel #$level [list set $name]} value]} {
        return [jobj name s $shown value s "<undefined>" kind s scalar size n 0]
    }
    return [valueJson $shown $value]
}

# Level and name of variable `name` of a scope of the stack frame frameId:
# local, global, or object (the instance variables of the TclOO object of
# a method frame, in the object's namespace).
proc ::tcldbg::target {frameId scope name} {
    variable frames
    switch -- $scope {
        global { return [list 0 $name] }
        object {
            set f [lindex $frames $frameId]
            if {![dict exists $f objns]} {
                error "no object in this frame"
            }
            return [list 0 [::tcl::dict::get $f objns]::$name]
        }
    }
    return [list [levelOf $frameId] $name]
}

proc ::tcldbg::varsAt {level scope {ns ""}} {
    if {$scope eq "object"} {
        set out {}
        foreach q [lsort -dictionary [info vars ${ns}::*]] {
            lappend out [varJson 0 $q [namespace tail $q]]
        }
        return [jarr $out]
    }
    if {$scope eq "global"} {
        set names [lsort -dictionary [uplevel #0 {info vars}]]
        set level 0
    } else {
        set names [lsort -dictionary [uplevel #$level {info vars}]]
    }
    set out {}
    foreach n $names {
        # Hide Tcl's own globals in the global scope.
        if {$level == 0 && $n in {tcl_rcFileName tcl_interactive tcl_pkgPath tcl_patchLevel tcl_version tcl_library auto_path auto_index env tcl_platform errorCode errorInfo tk_library tk_version tk_patchLevel tk_strictMotif}} {
            continue
        }
        lappend out [varJson $level $n]
    }
    return [jarr $out]
}

# Children of variable `name` (an array, dict or list) at `path`: a list of
# array keys, dict keys and list indices leading to a nested value.
proc ::tcldbg::childrenAt {level name path {start 0} {count 1000}} {
    set out {}
    set last [expr {$start + $count - 1}]
    if {[uplevel #$level [list array exists $name]]} {
        if {![llength $path]} {
            set keys [lsort -dictionary [uplevel #$level [list array names $name]]]
            foreach k [lrange $keys $start $last] {
                lappend out [valueJson $k [uplevel #$level [list set ${name}($k)]]]
            }
            return [jarr $out]
        }
        set value [uplevel #$level [list set ${name}([lindex $path 0])]]
        set path [lrange $path 1 end]
    } else {
        set value [uplevel #$level [list set $name]]
    }
    foreach p $path {
        switch -- [kindOf $value] {
            dict { set value [::tcl::dict::get $value $p] }
            list { set value [lindex $value $p] }
            default { error "cannot expand $name" }
        }
    }
    switch -- [kindOf $value] {
        dict {
            set i 0
            ::tcl::dict::for {k v} $value {
                if {$i > $last} {
                    break
                }
                if {$i >= $start} {
                    lappend out [valueJson $k $v]
                }
                incr i
            }
        }
        list {
            set i $start
            foreach v [lrange $value $start $last] {
                lappend out [valueJson $i $v]
                incr i
            }
        }
    }
    return [jarr $out]
}

# Value of `value` with the nested element at `path` (dict keys, list
# indices) replaced by `new`.
proc ::tcldbg::setIn {value path new} {
    if {![llength $path]} {
        return $new
    }
    set p [lindex $path 0]
    set rest [lrange $path 1 end]
    switch -- [kindOf $value] {
        dict { ::tcl::dict::set value $p [setIn [::tcl::dict::get $value $p] $rest $new] }
        list { lset value $p [setIn [lindex $value $p] $rest $new] }
        default { error "cannot change an element of this value" }
    }
    return $value
}

# Changes the element at `path` of variable `name` (an array, dict or list);
# returns the element's new value.
proc ::tcldbg::setPath {level name path new} {
    if {[uplevel #$level [list array exists $name]]} {
        set name ${name}([lindex $path 0])
        set path [lrange $path 1 end]
    }
    set value [uplevel #$level [list set $name]]
    uplevel #$level [list set $name [setIn $value $path $new]]
    return [preview $new]
}

proc ::tcldbg::isVarRef {expr} {
    return [regexp {^\$?(::)?[A-Za-z_][\w:]*(\([^()\[\]$]*\))?$} $expr]
}

proc ::tcldbg::evaluate {level expr context} {
    set expr [string trim $expr]
    if {[isVarRef $expr]} {
        set name [string trimleft $expr $]
        if {[uplevel #$level [list info exists $name]] || [uplevel #$level [list array exists $name]]} {
            return [varJson $level $name]
        }
        if {$context eq "hover" || [string index $expr 0] eq "\$"} {
            error "no variable \"$name\""
        }
    }
    if {$context eq "hover"} {
        error "not a variable"
    }
    set result [uplevel #$level $expr]
    return [jobj name s {} value s [display $result] kind s scalar size n 0]
}

proc ::tcldbg::stackJson {} {
    variable frames
    set out {}
    set all {}
    foreach f $frames {
        set lvl [dict get $f level]
        set name [dict get $f name]
        set args {}
        if {$lvl > 0 && ![catch {info level $lvl} call]} {
            set args [lmap a [callArgs $name $call] {brief $a}]
            if {[llength [split $name]] == 2
                    && ![catch {uplevel #$lvl {::oo::Helpers::self object}} obj]
                    && ![catch {info object namespace $obj} ns]} {
                dict set f objns $ns
            }
        }
        lappend all $f
        set extra {}
        if {[dict exists $f objns]} {
            set extra [list objns s [dict get $f objns]]
        }
        lappend out [jobj name s $name args s [join $args " "] file s [file nativename [dict get $f file]] line n [dict get $f line] level n $lvl {*}$extra]
    }
    set frames $all
    return [jarr $out]
}

# The arguments of a call (`info level`) of the proc or method `name`
# (`::Class method` for a method).
proc ::tcldbg::callArgs {name call} {
    if {[llength [split $name]] != 2} {
        return [lrange $call 1 end]
    }
    set m [lindex [split $name] 1]
    set first [lindex $call 0]
    if {$m eq "<constructor>"} {
        return [lrange $call [expr {[lindex $call 1] eq "new" ? 2 : 3}] end]
    }
    if {$m eq "<destructor>"} {
        return {}
    }
    if {[string match *next $first] || [string match *nextto $first]} {
        return [lrange $call [expr {[string match *nextto $first] ? 2 : 1}] end]
    }
    set i [lsearch -exact [lrange $call 1 end] $m]
    if {$i < 0} {
        return {}
    }
    return [lrange $call [expr {$i + 2}] end]
}
