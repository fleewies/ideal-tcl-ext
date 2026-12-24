# Static analysis of one Tcl document for the language server.
#
# Walks the commands found by the parser, descending into the braced words
# that are scripts for well-known commands (proc, namespace eval, if, while,
# for, foreach, switch, try, oo::class, itcl::class ...), and collects:
#   procs    definitions: dict {qname kind name args start end nameStart nameEnd cmt class}
#   calls    command words: {name ns start end argc memberclass strict}
#            (memberclass: the itcl class whose members are callable by name)
#   defined  commands created by other means (aliases, sqlite3 handles, objects ...)
#   imports  {ns pattern} from namespace import / namespace path
#   nsdefs   {qname start end} for each namespace eval
#   objcands {name ns obj}: "Class obj" calls, objects once Class is known
#   symbols  the document outline (nested dicts)
#   xsyms    workspace symbols that are not procs: {qname kind start end}
#            (namespaces, self/object methods, forwards; kind is the LSP SymbolKind)
#   scopes   {start end ns proc class} with their variables in vars
#   bodies   callable bodies, for the call hierarchy (see AddBody):
#            dict {qname kind start end nameStart nameEnd bs be class}
#   supers   inheritance: {class ns kind {{name start end} ...}}, kind is
#            superclass, mixin or inherit
#   cbs      {start end}: literal callback scripts (after, bind, -command)
#   cbcalls  {name ns start end}: commands named as a callback (after 10 foo)
#   errors   {start end message severity}

namespace eval ::tcllsp {
    variable A
    array set A {}
}

proc ::tcllsp::Qualify {ns name} {
    if {[string match ::* $name]} {
        set q $name
    } elseif {$ns eq "::"} {
        set q ::$name
    } else {
        set q ${ns}::$name
    }
    regsub -all {:::+} $q :: q
    return $q
}

proc ::tcllsp::NsOf {qname} {
    set q [namespace qualifiers $qname]
    if {$q eq ""} {
        return ::
    }
    return $q
}

proc ::tcllsp::LineStarts {text} {
    set starts {0}
    foreach m [regexp -all -indices -inline \n $text] {
        lappend starts [expr {[lindex $m 0] + 1}]
    }
    return $starts
}

proc ::tcllsp::Analyze {text} {
    variable A
    array unset A
    array set A {procs {} calls {} defined {} imports {} nsdefs {} scopes {}
        packages {} objcands {} xsyms {} bodies {} supers {} cbs {} cbcalls {}}
    set ::tclparse::errors {}
    # Parsed ranges are kept until the linter has run (see Ensure).
    ::tclparse::MemoReset
    set ::tclparse::memoOn 1
    set end [string length $text]
    lassign [::tclparse::Script $text 0 $end 0] cmds
    set ctx [dict create ns :: proc {} class {} memberclass {} scope [NewScope 0 $end :: {} {}]]
    set symbols [HoistDefines [MergeSymbols [WalkScript $text $cmds $ctx]]]

    set errors {}
    foreach e $::tclparse::errors {
        lassign $e s t msg
        lappend errors [list $s $t $msg 1]
        if {$msg eq "missing close-brace"} {
            set hint [BraceHint $text $s]
            if {$hint >= 0} {
                lappend errors [list $hint [expr {$hint + 1}] [expr {[InComment $text $hint]
                    ? "unbalanced brace in a comment: Tcl counts the braces of comments inside a braced block"
                    : "this block is probably the one missing its close-brace (see indentation)"}] 2]
            }
        }
    }
    foreach cmd $cmds {
        # A block closed too early, such as by a brace in one of its comments.
        set w [lindex [dict get $cmd words] 0]
        if {[dict get $w type] eq "bare" && [string index $text [dict get $w start]] eq "\}"} {
            lappend errors [list [dict get $w start] [expr {[dict get $w start] + 1}] \
                "unmatched close-brace: the block above ends earlier (Tcl counts the braces of comments)" 1]
        }
    }
    if {![llength $errors] && ![info complete $text]} {
        lappend errors [list [expr {max(0, $end - 1)}] $end "incomplete script (info complete)" 1]
    }
    set vars {}
    foreach id [lsort -integer [array names A -regexp {^[0-9]+$}]] {
        lappend vars $A($id)
    }
    return [dict create lineStarts [LineStarts $text] procs $A(procs) calls $A(calls) \
                defined $A(defined) imports $A(imports) nsdefs $A(nsdefs) \
                objcands $A(objcands) symbols $symbols scopes $A(scopes) vars $vars \
                errors $errors packages $A(packages) xsyms $A(xsyms) \
                bodies $A(bodies) supers $A(supers) cbs $A(cbs) cbcalls $A(cbcalls)]
}

proc ::tcllsp::NewScope {start end ns proc class {vars {}}} {
    variable A
    set id [llength $A(scopes)]
    lappend A(scopes) [list $start $end $ns $proc $class]
    set A($id) $vars
    return $id
}

proc ::tcllsp::AddVar {ctx name} {
    variable A
    regsub {\(.*$} $name {} name
    if {$name ne "" && ![regexp {[$\[]} $name]} {
        set id [dict get $ctx scope]
        if {$name ni $A($id)} {
            lappend A($id) $name
        }
    }
}

proc ::tcllsp::Define {qname} {
    variable A
    lappend A(defined) $qname
}

# A callable with a braced body (proc, method, constructor, itcl::body): the
# call hierarchy attributes the calls inside [bs, be) to it. kind is proc,
# method, constructor, destructor or classmethod (self/objdefine).
proc ::tcllsp::AddBody {qname kind cmd nameWord bodyWord class} {
    variable A
    if {$bodyWord eq "" || [dict get $bodyWord type] ne "brace"} {
        return
    }
    lappend A(bodies) [dict create qname $qname kind $kind \
        start [dict get $cmd start] end [dict get $cmd end] \
        nameStart [dict get $nameWord start] nameEnd [dict get $nameWord end] \
        bs [dict get $bodyWord cs] be [dict get $bodyWord ce] class $class]
}

# superclass / mixin / inherit of a class: the literal class names among words.
proc ::tcllsp::AddSupers {cname ctx kind words} {
    variable A
    set names {}
    foreach w $words {
        if {[dict get $w literal] && [dict get $w value] ne "" && ![string match -* [dict get $w value]]} {
            lappend names [list [dict get $w value] [dict get $w start] [dict get $w end]]
        }
    }
    if {[llength $names]} {
        lappend A(supers) [list $cname [dict get $ctx ns] $kind $names]
    }
}

# A word that is a callback: a braced script, a command name or [list cmd ...].
proc ::tcllsp::CallbackWord {text w ctx {walk 1}} {
    variable A
    set ns [dict get $ctx ns]
    if {[dict get $w type] eq "brace"} {
        lappend A(cbs) [list [dict get $w cs] [dict get $w ce]]
        if {$walk} {
            Body $text $w $ctx
        }
    } elseif {[dict get $w literal]} {
        set v [dict get $w value]
        if {$v ne "" && ![regexp {\s} $v]} {
            lappend A(cbcalls) [list $v $ns [dict get $w start] [dict get $w end]]
        }
    } elseif {[llength [dict get $w subs]] == 1} {
        set cmds [lindex [dict get $w subs] 0]
        if {[llength $cmds] == 1} {
            set ws [dict get [lindex $cmds 0] words]
            if {[llength $ws] >= 2 && [dict get [lindex $ws 0] literal] && [dict get [lindex $ws 0] value] eq "list" \
                    && [dict get [lindex $ws 1] literal]} {
                set cw [lindex $ws 1]
                lappend A(cbcalls) [list [dict get $cw value] $ns [dict get $cw start] [dict get $cw end]]
            }
        }
    }
}

# Callbacks given to after, bind and -command style options.
proc ::tcllsp::Callbacks {text name words val lit ctx} {
    set n [llength $words]
    if {$name eq "after" && $n >= 3 && [lindex $val 1] ni {cancel info}} {
        CallbackWord $text [lindex $words 2] $ctx 0
    } elseif {$name eq "bind" && $n >= 4} {
        set w [lindex $words end]
        if {[dict get $w type] eq "brace" || ![dict get $w literal]} {
            CallbackWord $text $w $ctx
        }
    }
    for {set i 1} {$i < $n - 1} {incr i} {
        if {[lindex $lit $i] && [string match -*command [lindex $val $i]]} {
            CallbackWord $text [lindex $words [expr {$i + 1}]] $ctx
        }
    }
}

# "$this method" and "[self] method" in a class: a call of that method.
proc ::tcllsp::ThisCall {text words ctx} {
    variable A
    if {[llength $words] < 2 || [dict get $ctx class] eq ""} {
        return
    }
    set w0 [lindex $words 0]
    set w1 [lindex $words 1]
    if {![dict get $w1 literal] || [dict get $w1 expand]} {
        return
    }
    if {[string range $text [dict get $w0 start] [expr {[dict get $w0 end] - 1}]] in {{$this} {${this}} {[self]}}} {
        lappend A(calls) [list [dict get $ctx class]::[dict get $w1 value] :: \
            [dict get $w1 start] [dict get $w1 end] -1 {} 0]
    }
}

proc ::tcllsp::WalkScript {text cmds ctx} {
    set syms {}
    foreach cmd $cmds {
        lappend syms {*}[WalkCommand $text $cmd $ctx]
    }
    return $syms
}

# Walks a braced word as a script; extra dict entries in sub override ctx
# and open a new variable scope when "proc" is given.
proc ::tcllsp::Body {text w ctx {sub {}} {vars {}}} {
    if {$w eq "" || [dict get $w type] ne "brace"} {
        return {}
    }
    set cs [dict get $w cs]
    set ce [dict get $w ce]
    if {[llength $sub]} {
        set ctx [dict merge $ctx $sub]
        if {[dict exists $sub proc] || [dict exists $sub ns]} {
            dict set ctx scope [NewScope $cs $ce [dict get $ctx ns] [dict get $ctx proc] \
                                    [dict get $ctx memberclass] $vars]
        }
    }
    lassign [::tclparse::Script $text $cs $ce 0] cmds
    return [WalkScript $text $cmds $ctx]
}

proc ::tcllsp::Expr {text w ctx} {
    if {$w ne "" && [dict get $w type] eq "brace"} {
        foreach sub [::tclparse::ExprSubs $text [dict get $w cs] [dict get $w ce]] {
            WalkScript $text $sub $ctx
        }
    }
}

proc ::tcllsp::Symbol {name kind cmd nameWord {detail {}} {children {}}} {
    dict create name $name kind $kind detail $detail \
        start [dict get $cmd start] end [dict get $cmd end] \
        selStart [dict get $nameWord start] selEnd [dict get $nameWord end] \
        children $children
}

# One outline node per class and per namespace: the oo::define, oo::objdefine
# and namespace eval commands of a name already seen at the same level go
# into its first node (an oo::class if there is one), children in file order.
# Methods of oo::objdefine on a class get "self" in their detail.
proc ::tcllsp::MergeSymbols {syms} {
    set out {}
    set at {}
    foreach s $syms {
        dict set s children [MergeSymbols [dict get $s children]]
        set kind [dict get $s kind]
        if {$kind ni {3 5 19}} {
            lappend out $s
            continue
        }
        set key [expr {$kind == 3 ? "ns" : "class"}],[string trimleft [dict get $s name] :]
        if {![dict exists $at $key]} {
            dict set at $key [llength $out]
            lappend out $s
            continue
        }
        set i [dict get $at $key]
        set first [lindex $out $i]
        set children [dict get $s children]
        if {$kind == 19 && [dict get $first kind] == 5} {
            set cs {}
            foreach c $children {
                if {[dict get $c kind] == 6 && ![string match self* [dict get $c detail]]} {
                    dict set c detail [string trim "self [dict get $c detail]"]
                }
                lappend cs $c
            }
            set children $cs
        } elseif {$kind == 5 && [dict get $s detail] ne "oo::define" && [dict get $first detail] eq "oo::define"} {
            # The class definition comes after an oo::define: it names the node.
            foreach f {name detail start end selStart selEnd} {
                dict set first $f [dict get $s $f]
            }
            dict set first qname [dict get $s qname]
            dict set first kind 5
        }
        set all [concat [dict get $first children] $children]
        set order {}
        foreach c $all {
            lappend order [list [dict get $c start] $c]
        }
        set merged {}
        foreach e [lsort -integer -index 0 $order] {
            lappend merged [lindex $e 1]
        }
        dict set first children [MergeSymbols $merged]
        lset out $i $first
    }
    return $out
}

# The class (or object) name of oo::define / oo::objdefine as a reference:
# go to definition and find references reach it; never reported as unknown.
proc ::tcllsp::ClassRef {ctx w} {
    variable A
    lappend A(calls) [list [dict get $w value] [dict get $ctx ns] [dict get $w start] [dict get $w end] -1 {} 0]
}

# oo::define / oo::objdefine nodes of a class created elsewhere in the file
# (another level, such as a class inside a namespace eval) go into the
# class node, matched by qualified name.
proc ::tcllsp::HoistDefines {syms} {
    variable Hoist
    set classes [ClassNames $syms]
    set Hoist {}
    set syms [ExtractDefines $syms $classes]
    if {![dict size $Hoist]} {
        return $syms
    }
    return [InsertDefines $syms]
}

proc ::tcllsp::IsDefineNode {s} {
    expr {[dict exists $s qname] && [dict get $s detail] in {oo::define oo::objdefine}}
}

proc ::tcllsp::ClassNames {syms} {
    set out {}
    foreach s $syms {
        if {[dict get $s kind] == 5 && [dict exists $s qname] && ![IsDefineNode $s]} {
            dict set out [dict get $s qname] 1
        }
        set out [dict merge $out [ClassNames [dict get $s children]]]
    }
    return $out
}

proc ::tcllsp::ExtractDefines {syms classes} {
    variable Hoist
    set out {}
    foreach s $syms {
        if {[IsDefineNode $s] && [dict exists $classes [dict get $s qname]]} {
            set cs {}
            foreach c [dict get $s children] {
                if {[dict get $s kind] == 19 && [dict get $c kind] == 6 && ![string match self* [dict get $c detail]]} {
                    dict set c detail [string trim "self [dict get $c detail]"]
                }
                lappend cs $c
            }
            dict lappend Hoist [dict get $s qname] {*}$cs
            continue
        }
        dict set s children [ExtractDefines [dict get $s children] $classes]
        lappend out $s
    }
    return $out
}

proc ::tcllsp::InsertDefines {syms} {
    variable Hoist
    set out {}
    foreach s $syms {
        set children [InsertDefines [dict get $s children]]
        if {[dict exists $s qname] && ![IsDefineNode $s] && [dict exists $Hoist [dict get $s qname]]} {
            set order {}
            foreach c [concat $children [dict get $Hoist [dict get $s qname]]] {
                lappend order [list [dict get $c start] $c]
            }
            set children {}
            foreach e [lsort -integer -index 0 $order] {
                lappend children [lindex $e 1]
            }
            dict unset Hoist [dict get $s qname]
        }
        dict set s children $children
        lappend out $s
    }
    return $out
}

# A workspace symbol that is not a proc (see xsyms).
proc ::tcllsp::XSym {qname kind nameWord} {
    variable A
    lappend A(xsyms) [list $qname $kind [dict get $nameWord start] [dict get $nameWord end]]
}

# Field (8) or variable (13) symbols for the literal names among words.
proc ::tcllsp::VarSymbols {cmd words kind} {
    set syms {}
    foreach w $words {
        if {[dict get $w literal]} {
            set v [dict get $w value]
            if {$v ne "" && ![string match -* $v] && ![regexp {[$\[]} $v]} {
                lappend syms [Symbol $v $kind $cmd $w]
            }
        }
    }
    return $syms
}

proc ::tcllsp::ArgNames {argspec} {
    if {[catch {
        set names {}
        foreach a $argspec {
            lappend names [lindex $a 0]
        }
    }]} {
        return {}
    }
    return $names
}

proc ::tcllsp::WalkCommand {text cmd ctx} {
    variable A
    set words [dict get $cmd words]
    set n [llength $words]
    set expand 0
    foreach w $words {
        if {[dict get $w expand]} {
            set expand 1
        }
        foreach sub [dict get $w subs] {
            WalkScript $text $sub $ctx
        }
    }
    set w0 [lindex $words 0]
    if {![dict get $w0 literal] || [dict get $w0 expand]} {
        ThisCall $text $words $ctx
        return {}
    }
    set name [dict get $w0 value]
    set ns [dict get $ctx ns]
    set argc [expr {$expand ? -1 : $n - 1}]
    lappend A(calls) [list $name $ns [dict get $w0 start] [dict get $w0 end] $argc [dict get $ctx memberclass] 1]

    # Word accessors.
    set lit {}
    set val {}
    foreach w $words {
        lappend lit [dict get $w literal]
        lappend val [expr {[dict get $w literal] ? [dict get $w value] : ""}]
    }
    if {$n >= 3} {
        Callbacks $text [string trimleft $name :] $words $val $lit $ctx
    }
    set syms {}
    switch -- [string trimleft $name :] {
        proc {
            if {$n == 4 && [lindex $lit 1]} {
                set pname [lindex $val 1]
                set qname [Qualify $ns $pname]
                set argspec [expr {[lindex $lit 2] ? [lindex $val 2] : ""}]
                set nw [lindex $words 1]
                lappend A(procs) [dict create qname $qname kind proc name $pname args $argspec \
                    start [dict get $cmd start] end [dict get $cmd end] \
                    nameStart [dict get $nw start] nameEnd [dict get $nw end] \
                    cmt [dict get $cmd cmt] class [dict get $ctx class]]
                AddBody $qname proc $cmd $nw [lindex $words 3] [dict get $ctx class]
                set children [Body $text [lindex $words 3] $ctx \
                    [dict create ns [NsOf $qname] proc $qname] [ArgNames $argspec]]
                return [list [Symbol $pname 12 $cmd $nw $argspec $children]]
            }
        }
        namespace {
            switch -- [lindex $val 1] {
                eval {
                    if {$n >= 3 && [lindex $lit 2]} {
                        set nsq [Qualify $ns [lindex $val 2]]
                        lappend A(nsdefs) [list $nsq [dict get $cmd start] [dict get $cmd end]]
                        XSym $nsq 3 [lindex $words 2]
                        set children {}
                        if {$n == 4} {
                            set children [Body $text [lindex $words 3] $ctx [dict create ns $nsq proc {}]]
                        }
                        return [list [Symbol [lindex $val 2] 3 $cmd [lindex $words 2] {} $children]]
                    }
                }
                import {
                    foreach v [lrange $val 2 end] {
                        if {$v ne "" && $v ne "-force"} {
                            lappend A(imports) [list $ns [Qualify $ns $v]]
                        }
                    }
                }
                path {
                    if {[lindex $lit 2]} {
                        catch {
                            foreach p [lindex $val 2] {
                                lappend A(imports) [list $ns [Qualify $ns $p]::*]
                            }
                        }
                    }
                }
                ensemble {
                    if {[lindex $val 2] eq "create"} {
                        set cmdName $ns
                        foreach {o v} [lrange $val 3 end] {
                            if {$o eq "-command" && $v ne ""} {
                                set cmdName [Qualify $ns $v]
                            }
                        }
                        if {$cmdName ne "::"} {
                            Define $cmdName
                        }
                    }
                }
            }
        }
        if {
            set i 1
            while {$i < $n} {
                Expr $text [lindex $words $i] $ctx
                incr i
                if {[lindex $val $i] eq "then"} {
                    incr i
                }
                lappend syms {*}[Body $text [lindex $words $i] $ctx]
                incr i
                if {$i >= $n} {
                    break
                }
                set kw [lindex $val $i]
                if {$kw eq "elseif"} {
                    incr i
                    continue
                }
                if {$kw eq "else"} {
                    incr i
                }
                lappend syms {*}[Body $text [lindex $words $i] $ctx]
                break
            }
        }
        expr {
            for {set i 1} {$i < $n} {incr i} {
                Expr $text [lindex $words $i] $ctx
            }
        }
        while {
            if {$n == 3} {
                Expr $text [lindex $words 1] $ctx
                lappend syms {*}[Body $text [lindex $words 2] $ctx]
            }
        }
        for {
            if {$n == 5} {
                Body $text [lindex $words 1] $ctx
                Expr $text [lindex $words 2] $ctx
                Body $text [lindex $words 3] $ctx
                lappend syms {*}[Body $text [lindex $words 4] $ctx]
            }
        }
        foreach - lmap {
            if {$n >= 4} {
                for {set i 1} {$i < $n - 1} {incr i 2} {
                    if {[lindex $lit $i]} {
                        catch {
                            foreach v [lindex $val $i] {
                                AddVar $ctx $v
                            }
                        }
                    }
                }
                lappend syms {*}[Body $text [lindex $words end] $ctx]
            }
        }
        dict {
            switch -- [lindex $val 1] {
                for - map {
                    if {$n == 5} {
                        catch {
                            foreach v [lindex $val 2] {
                                AddVar $ctx $v
                            }
                        }
                        lappend syms {*}[Body $text [lindex $words 4] $ctx]
                    }
                }
                with - update {
                    if {$n >= 4} {
                        lappend syms {*}[Body $text [lindex $words end] $ctx]
                    }
                }
            }
        }
        catch {
            if {$n >= 2} {
                lappend syms {*}[Body $text [lindex $words 1] $ctx]
                foreach v [lrange $val 2 end] {
                    AddVar $ctx $v
                }
            }
        }
        try {
            if {$n >= 2} {
                lappend syms {*}[Body $text [lindex $words 1] $ctx]
                set i 2
                while {$i < $n} {
                    switch -- [lindex $val $i] {
                        on - trap {
                            catch {
                                foreach v [lindex $val [expr {$i + 2}]] {
                                    AddVar $ctx $v
                                }
                            }
                            lappend syms {*}[Body $text [lindex $words [expr {$i + 3}]] $ctx]
                            incr i 4
                        }
                        finally {
                            lappend syms {*}[Body $text [lindex $words [expr {$i + 1}]] $ctx]
                            incr i 2
                        }
                        default {
                            incr i
                        }
                    }
                }
            }
        }
        switch {
            set i 1
            while {$i < $n - 1 && [string match -* [lindex $val $i]]} {
                set o [lindex $val $i]
                incr i
                if {$o eq "--"} {
                    break
                }
                if {$o in {-matchvar -indexvar}} {
                    AddVar $ctx [lindex $val $i]
                    incr i
                }
            }
            incr i
            if {$n - $i == 1} {
                set w [lindex $words $i]
                if {[dict get $w type] eq "brace"} {
                    set items [::tclparse::ListWords $text [dict get $w cs] [dict get $w ce]]
                    foreach {p b} $items {
                        if {$b ne "" && !([dict get $b literal] && [dict get $b value] eq "-")} {
                            lappend syms {*}[Body $text $b $ctx]
                        }
                    }
                }
            } else {
                for {incr i} {$i < $n} {incr i 2} {
                    lappend syms {*}[Body $text [lindex $words $i] $ctx]
                }
            }
        }
        eval - time {
            if {$n >= 2} {
                lappend syms {*}[Body $text [lindex $words 1] $ctx]
            }
        }
        uplevel {
            if {$n == 2 || $n == 3} {
                lappend syms {*}[Body $text [lindex $words end] $ctx]
            }
        }
        after {
            if {$n >= 3} {
                Body $text [lindex $words end] $ctx
            }
        }
        oo::class - oo::abstract - oo::singleton - oo::configurable {
            if {[lindex $val 1] eq "create" && $n >= 3 && [lindex $lit 2]} {
                return [list [ClassSymbol $text $cmd $words $ctx [lindex $val 2] [lindex $words 3] 0 \
                                  [string trimleft $name :]]]
            }
        }
        oo::objdefine {
            if {$n >= 3 && [lindex $lit 1]} {
                set oname [Qualify $ns [lindex $val 1]]
                ClassRef $ctx [lindex $words 1]
                if {$n == 3} {
                    set children [ClassBody $text [lindex $words 2] $oname $ctx 0 obj]
                } else {
                    set children [ClassDefCommand $text [lrange $words 2 end] $cmd $oname $ctx 0 obj]
                }
                set sym [Symbol [lindex $val 1] 19 $cmd [lindex $words 1] oo::objdefine $children]
                return [list [dict replace $sym qname $oname]]
            }
        }
        itcl::body {
            if {$n == 4 && [lindex $lit 1]} {
                set qname [Qualify $ns [lindex $val 1]]
                set cname [NsOf $qname]
                set argspec [expr {[lindex $lit 2] ? [lindex $val 2] : ""}]
                set sub [dict create ns [NsOf $cname] proc $qname class $cname memberclass $cname]
                AddBody $qname method $cmd [lindex $words 1] [lindex $words 3] $cname
                set children [Body $text [lindex $words 3] $ctx $sub [ArgNames $argspec]]
                return [list [Symbol [lindex $val 1] 6 $cmd [lindex $words 1] $argspec $children]]
            }
        }
        itcl::class {
            if {$n == 3 && [lindex $lit 1]} {
                return [list [ClassSymbol $text $cmd $words $ctx [lindex $val 1] [lindex $words 2] 1]]
            }
        }
        oo::define {
            if {$n >= 3 && [lindex $lit 1]} {
                set cname [Qualify $ns [lindex $val 1]]
                ClassRef $ctx [lindex $words 1]
                if {$n == 3} {
                    set children [ClassBody $text [lindex $words 2] $cname $ctx 0]
                } else {
                    set children [ClassDefCommand $text [lrange $words 2 end] $cmd $cname $ctx 0]
                }
                set sym [Symbol [lindex $val 1] 5 $cmd [lindex $words 1] oo::define $children]
                return [list [dict replace $sym qname $cname]]
            }
        }
        interp {
            switch -- [lindex $val 1] {
                alias {
                    if {$n >= 4 && [lindex $lit 2] && [lindex $val 2] eq "" && [lindex $lit 3]} {
                        Define [Qualify :: [lindex $val 3]]
                    }
                }
                create {
                    set v [lindex $val end]
                    if {$n >= 3 && [lindex $lit end] && ![string match -* $v]} {
                        Define [Qualify :: $v]
                    }
                }
            }
        }
        sqlite3 - coroutine {
            if {$n >= 2 && [lindex $lit 1]} {
                Define [Qualify $ns [lindex $val 1]]
            }
        }
        image {
            if {[lindex $val 1] eq "create" && $n >= 4 && [lindex $lit 3] && ![string match -* [lindex $val 3]]} {
                Define [Qualify :: [lindex $val 3]]
            }
        }
        rename {
            if {$n == 3 && [lindex $lit 2] && [lindex $val 2] ne ""} {
                Define [Qualify $ns [lindex $val 2]]
            }
        }
        package {
            if {[lindex $val 1] eq "require"} {
                foreach v [lrange $val 2 end] {
                    if {![string match -* $v]} {
                        lappend A(packages) $v
                        break
                    }
                }
            }
        }
        set - incr - append - lappend - gets {
            set i [expr {$name eq "gets" ? 2 : 1}]
            if {$n > $i && [lindex $lit $i]} {
                AddVar $ctx [lindex $val $i]
            }
        }
        lassign {
            foreach v [lrange $val 2 end] {
                AddVar $ctx $v
            }
        }
        variable {
            set names {}
            for {set i 1} {$i < $n} {incr i 2} {
                AddVar $ctx [lindex $val $i]
                lappend names [lindex $words $i]
            }
            # Namespace variables (not the declarations inside procs).
            if {[dict get $ctx proc] eq ""} {
                return [VarSymbols $cmd $names 13]
            }
        }
        global {
            foreach v [lrange $val 1 end] {
                AddVar $ctx [namespace tail $v]
            }
        }
        upvar {
            set i [expr {($n - 1) % 2 ? 2 : 1}]
            for {incr i} {$i < $n} {incr i 2} {
                AddVar $ctx [lindex $val $i]
            }
        }
        my {
            if {$n >= 2 && [lindex $lit 1] && [dict get $ctx class] ne ""} {
                set w1 [lindex $words 1]
                lappend A(calls) [list [dict get $ctx class]::[lindex $val 1] :: \
                    [dict get $w1 start] [dict get $w1 end] [expr {$expand ? -1 : $n - 2}] {} 0]
            }
        }
    }
    # "Class create obj" and "ItclClass obj" create commands.
    if {$n >= 3 && [lindex $val 1] eq "create" && [lindex $lit 2] && $name ni {namespace image font interp oo::class ::oo::class oo::abstract ::oo::abstract oo::singleton ::oo::singleton oo::configurable ::oo::configurable}} {
        Define [Qualify $ns [lindex $val 2]]
    } elseif {$n >= 2 && [lindex $lit 1] && ![string match -* [lindex $val 1]]} {
        lappend A(objcands) [list $name $ns [lindex $val 1]]
    }
    return $syms
}

proc ::tcllsp::ClassSymbol {text cmd words ctx cname bodyWord itcl {detail oo::class}} {
    variable A
    set ns [dict get $ctx ns]
    set qname [Qualify $ns $cname]
    set nw [lindex $words [expr {$itcl ? 1 : 2}]]
    lappend A(procs) [dict create qname $qname kind class name $cname args {} \
        start [dict get $cmd start] end [dict get $cmd end] \
        nameStart [dict get $nw start] nameEnd [dict get $nw end] \
        cmt [dict get $cmd cmt] class {} sys [expr {$itcl ? "itcl" : "oo"}]]
    set children [ClassBody $text $bodyWord $qname $ctx $itcl]
    set sym [Symbol $cname 5 $cmd $nw [expr {$itcl ? "itcl::class" : $detail}] $children]
    return [dict replace $sym qname $qname]
}

# mode: "" for a class, "self" for the class object's own methods, "obj" for
# oo::objdefine. Only the methods of a class go to procs (my, completion,
# argument checks); the others are workspace symbols only.
proc ::tcllsp::ClassBody {text w cname ctx itcl {mode {}}} {
    if {$w eq "" || [dict get $w type] ne "brace"} {
        return {}
    }
    lassign [::tclparse::Script $text [dict get $w cs] [dict get $w ce] 0] cmds
    set syms {}
    foreach cmd $cmds {
        set words [dict get $cmd words]
        set w0 [lindex $words 0]
        if {[dict get $w0 literal] && [dict get $w0 value] in {public protected private}} {
            set words [lrange $words 1 end]
            if {[llength $words] == 1} {
                lappend syms {*}[ClassBody $text [lindex $words 0] $cname $ctx $itcl $mode]
                continue
            }
        }
        if {[llength $words]} {
            lappend syms {*}[ClassDefCommand $text $words $cmd $cname $ctx $itcl $mode]
        }
    }
    return $syms
}

proc ::tcllsp::ClassDefCommand {text words cmd cname ctx itcl {mode {}}} {
    variable A
    set n [llength $words]
    set w0 [lindex $words 0]
    if {![dict get $w0 literal]} {
        return {}
    }
    set cns [NsOf $cname]
    set sub [dict create ns $cns proc $cname class $cname memberclass [expr {$itcl ? $cname : ""}]]
    set w0v [dict get $w0 value]
    if {$w0v in {public protected private} && $n >= 2} {
        # oo::define C private method ... (Tcl 9), itcl "public method" in one line.
        return [ClassDefCommand $text [lrange $words 1 end] $cmd $cname $ctx $itcl $mode]
    }
    switch -- $w0v {
        self {
            if {$mode eq "" && !$itcl} {
                if {$n == 2} {
                    return [ClassBody $text [lindex $words 1] $cname $ctx 0 self]
                } elseif {$n > 2} {
                    return [ClassDefCommand $text [lrange $words 1 end] $cmd $cname $ctx 0 self]
                }
            }
        }
        classmethod {
            if {$mode eq "" && !$itcl} {
                return [ClassDefCommand $text [lreplace $words 0 0 [dict replace $w0 value method]] \
                            $cmd $cname $ctx 0 self]
            }
        }
        method - proc {
            set nw [lindex $words 1]
            if {$n >= 3 && [dict get $nw literal]} {
                set mname [dict get $nw value]
                set aw [lindex $words 2]
                set argspec [expr {[dict get $aw literal] ? [dict get $aw value] : ""}]
                set kind [expr {$w0v eq "proc" ? "proc" : "method"}]
                set qname ${cname}::$mname
                if {$mode eq ""} {
                    lappend A(procs) [dict create qname $qname kind $kind name $mname args $argspec \
                        start [dict get $cmd start] end [dict get $cmd end] \
                        nameStart [dict get $nw start] nameEnd [dict get $nw end] \
                        cmt [dict get $cmd cmt] class $cname]
                } else {
                    XSym $qname 6 $nw
                }
                set children {}
                if {$n >= 4} {
                    AddBody $qname [expr {$mode eq "" ? $kind : "classmethod"}] $cmd $nw [lindex $words end] $cname
                    dict set sub proc $qname
                    set children [Body $text [lindex $words end] $ctx $sub [ArgNames $argspec]]
                }
                set detail $argspec
                if {$mode eq "self"} {
                    set detail [string trim "self $argspec"]
                }
                return [list [Symbol $mname [expr {$kind eq "proc" ? 12 : 6}] $cmd $nw $detail $children]]
            }
        }
        forward {
            set nw [lindex $words 1]
            if {$n >= 2 && [dict get $nw literal]} {
                XSym ${cname}::[dict get $nw value] 6 $nw
                set target {}
                foreach w [lrange $words 2 end] {
                    lappend target [expr {[dict get $w literal] ? [dict get $w value] : "..."}]
                }
                set detail [string trim "[expr {$mode eq "self" ? "self " : ""}]forward [join $target]"]
                return [list [Symbol [dict get $nw value] 6 $cmd $nw $detail]]
            }
        }
        variable - common {
            if {$itcl} {
                # itcl: variable name ?init? ?config?
                if {$n >= 2} {
                    return [VarSymbols $cmd [list [lindex $words 1]] 8]
                }
            } elseif {$w0v eq "variable"} {
                return [VarSymbols $cmd [lrange $words 1 end] 8]
            }
        }
        superclass - mixin - inherit {
            if {$mode eq "" && ($w0v eq "inherit") == $itcl} {
                AddSupers $cname $ctx $w0v [lrange $words 1 end]
            }
        }
        constructor {
            if {$n >= 3} {
                set aw [lindex $words 1]
                set argspec [expr {[dict get $aw literal] ? [dict get $aw value] : ""}]
                AddBody ${cname}::constructor constructor $cmd $w0 [lindex $words end] $cname
                set children [Body $text [lindex $words end] $ctx $sub [ArgNames $argspec]]
                return [list [Symbol constructor 9 $cmd $w0 $argspec $children]]
            }
        }
        destructor {
            if {$n >= 2} {
                AddBody ${cname}::destructor destructor $cmd $w0 [lindex $words end] $cname
                set children [Body $text [lindex $words end] $ctx $sub]
                return [list [Symbol destructor 6 $cmd $w0 {} $children]]
            }
        }
    }
    return {}
}

# 1 when offset o is in a comment line.
proc ::tcllsp::InComment {text o} {
    set ls [expr {[string last \n $text $o] + 1}]
    return [regexp {\A[ \t]*#} [string range $text $ls $o]]
}

# Offset of the "{" that is most likely unclosed, judging by indentation,
# among the blocks inside the unclosed word opened at offset o; -1 if none.
proc ::tcllsp::BraceHint {text o} {
    set stack {}
    set len [string length $text]
    set j [expr {$o + 1}]
    while {[regexp -start $j -indices {[{}\\]} $text m]} {
        set m [lindex $m 0]
        set c [string index $text $m]
        set j [expr {$m + 1}]
        if {$c eq "\\"} {
            incr j
        } elseif {$c eq "\{"} {
            lappend stack $m
        } elseif {[llength $stack]} {
            set p [lindex $stack end]
            set stack [lrange $stack 0 end-1]
            set ls [expr {[string last \n $text $m] + 1}]
            if {[string trim [string range $text $ls [expr {$m - 1}]]] eq ""} {
                set closeIndent [expr {$m - $ls}]
                set pls [expr {[string last \n $text $p] + 1}]
                regexp -start $pls -indices {\A[ \t]*} $text pm
                set openIndent [expr {[lindex $pm 1] + 1 - $pls}]
                if {$closeIndent < $openIndent} {
                    return $p
                }
            }
        }
    }
    if {[llength $stack]} {
        return [lindex $stack end]
    }
    return -1
}
