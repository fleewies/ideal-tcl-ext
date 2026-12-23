# Contextual completion (sub-commands, options, option values, methods) and signature help.
# Specification: docs/specs/completion.md. The language server calls Comp::Complete and Comp::Signature.
#
# A "node" describes a command, a sub-command or an object: a dict with
#   label   usage text, e.g. "string compare ?-nocase? string1 string2"
#   params  the part of the label after the name
#   subs    dict name -> node
#   opts    dict option -> "" (flag) | * (free value) | ? (unknown) | {enumerated values}
#   mode    leading | trailing (where options may appear)   fixed  positional words before the options
#   penum   dict positional index -> enumerated values       names  1 when only option names are accepted

namespace eval ::tcllsp::Comp {
    variable cache
    array set cache {}
    variable alias {-bg -background -fg -foreground -bd -borderwidth}
}

# ------------------------------------------------------------ the command under the cursor

# Is the brace that would be word number [llength words] of this command a script?
proc ::tcllsp::Comp::IsScript {words} {
    set cmd [string trimleft [lindex $words 0] :]
    set i [llength $words]
    set prev [lindex $words end]
    switch -- $cmd {
        if {return [expr {$i >= 2 && $prev ne "elseif"}]}
        else - finally - destructor - catch - time {return [expr {$i == 1}]}
        elseif {return [expr {$i >= 2}]}
        while {return [expr {$i == 2}]}
        for {return [expr {$i in {1 3 4}}]}
        foreach - lmap {return [expr {$i >= 3}]}
        proc - method - classmethod {return [expr {$i == 3}]}
        constructor {return [expr {$i == 2}]}
        try {return [expr {$i == 1 || $prev eq "finally" || [lindex $words end-2] in {on trap}}]}
        eval - uplevel {return [expr {$i >= 1}]}
        after {return [expr {$i >= 2}]}
        namespace {return [expr {$i == 3 && [lindex $words 1] eq "eval"}]}
        oo::class {return [expr {$i == 3 && [lindex $words 1] eq "create"}]}
        oo::define - itcl::class - snit::type {return [expr {$i == 2}]}
    }
    return 0
}

# {words partial} of the innermost command that ends at offset, or {} when nothing can be completed there
# (comment, quoted string, data brace). Only the logical line is read.
proc ::tcllsp::Comp::Parse {text offset} {
    set ls [expr {[string last \n $text [expr {$offset - 1}]] + 1}]
    for {set n 0} {$n < 20 && $ls > 1 && [string index $text [expr {$ls - 2}]] eq "\\"} {incr n} {
        set ls [expr {[string last \n $text [expr {$ls - 2}]] + 1}]
    }
    set pre [string map [list "\\\n" " " \r {}] [string range $text $ls [expr {$offset - 1}]]]
    set len [string length $pre]
    # One frame per nesting level: W words, C word in progress, Q in a quoted word,
    # K kind (top, br = [..], sc = script brace, data = other brace), B nested braces of a data frame.
    set d 0
    set W(0) {}
    set C(0) ""
    set Q(0) 0
    set K(0) top
    set B(0) 0
    for {set i 0} {$i < $len} {incr i} {
        set c [string index $pre $i]
        if {$K($d) eq "data"} {
            switch -- $c {
                "\\" {incr i}
                "\{" {incr B($d)}
                "\}" {
                    if {[incr B($d) -1] < 0} {
                        incr d -1
                        append C($d) "\{\}"
                    }
                }
                "\[" {
                    incr d
                    set W($d) {}; set C($d) ""; set Q($d) 0; set K($d) br; set B($d) 0
                }
            }
            continue
        }
        switch -- $c {
            "\\" {
                append C($d) [string range $pre $i [expr {$i + 1}]]
                incr i
            }
            " " - "\t" {
                if {$Q($d)} {
                    append C($d) $c
                } elseif {$C($d) ne ""} {
                    lappend W($d) $C($d)
                    set C($d) ""
                }
            }
            ";" - "\n" {
                if {$Q($d)} {
                    append C($d) $c
                } else {
                    set W($d) {}
                    set C($d) ""
                }
            }
            "\"" {
                if {$Q($d)} {
                    set Q($d) 0
                    append C($d) $c
                } elseif {$C($d) eq ""} {
                    set Q($d) 1
                    set C($d) $c
                } else {
                    append C($d) $c
                }
            }
            "\[" {
                incr d
                set W($d) {}; set C($d) ""; set Q($d) 0; set K($d) br; set B($d) 0
            }
            "\]" {
                if {$K($d) eq "br"} {
                    incr d -1
                    append C($d) "\[\]"
                } else {
                    append C($d) $c
                }
            }
            "\{" {
                if {$Q($d) || $C($d) ne ""} {
                    append C($d) $c
                } elseif {[IsScript $W($d)]} {
                    incr d
                    set W($d) {}; set C($d) ""; set Q($d) 0; set K($d) sc; set B($d) 0
                } else {
                    # A data word: skipped when it closes before the cursor, otherwise a frame of its own.
                    set depth 0
                    set j $i
                    while {$j < $len} {
                        set cj [string index $pre $j]
                        if {$cj eq "\\"} {
                            incr j
                        } elseif {$cj eq "\{"} {
                            incr depth
                        } elseif {$cj eq "\}" && [incr depth -1] == 0} {
                            break
                        }
                        incr j
                    }
                    if {$j < $len} {
                        append C($d) [string range $pre $i $j]
                        set i $j
                    } else {
                        incr d
                        set W($d) {}; set C($d) ""; set Q($d) 0; set K($d) data; set B($d) 0
                    }
                }
            }
            "\}" {
                if {$K($d) eq "sc" && !$Q($d)} {
                    incr d -1
                    append C($d) "\{\}"
                } else {
                    append C($d) $c
                }
            }
            "#" {
                if {$C($d) eq "" && ![llength $W($d)] && !$Q($d)} {
                    return {}
                }
                append C($d) $c
            }
            default {
                append C($d) $c
            }
        }
    }
    if {$K($d) eq "data" || $Q($d)} {
        return {}
    }
    set words $W($d)
    if {[llength $words]} {
        lset words 0 [string trimleft [lindex $words 0] :]
        if {[lindex $words 0] eq ""} {
            return {}
        }
    }
    return [list $words $C($d)]
}

# ------------------------------------------------------------ nodes

proc ::tcllsp::Comp::Node {label params {subs {}} {opts {}} {mode trailing} {fixed 0}} {
    dict create label $label params $params subs $subs opts $opts mode $mode fixed $fixed penum {} names 0 skip 0
}

proc ::tcllsp::Comp::FirstForm {synopsis} {
    string trim [lindex [split $synopsis |] 0]
}

# Options of a widget class: the union of its option sets.
proc ::tcllsp::Comp::WidgetOpts {cls} {
    variable ::tcllsp::widget
    variable ::tcllsp::optdb
    set out {}
    foreach s [lindex $widget($cls) 0] {
        set out [dict merge $out $optdb($s)]
    }
    return $out
}

# Node of a command of the signature base (cached), or {}.
proc ::tcllsp::Comp::NodeOf {cmd} {
    variable cache
    variable ::tcllsp::builtin
    variable ::tcllsp::subsig
    variable ::tcllsp::optdb
    variable ::tcllsp::optmode
    variable ::tcllsp::subcommands
    variable ::tcllsp::widget
    if {[info exists cache($cmd)]} {
        return $cache($cmd)
    }
    set node {}
    if {[info exists builtin($cmd)] || [info exists subsig($cmd)] || [info exists widget($cmd)]} {
        if {[info exists builtin($cmd)]} {
            set label [FirstForm [lindex $builtin($cmd) 2]]
        } else {
            set label $cmd
        }
        set params [string trim [regsub {^\S+} $label {}]]
        set subs {}
        if {[info exists subsig($cmd)]} {
            dict for {s syn} $subsig($cmd) {
                set sopts {}
                set key "$cmd $s"
                if {[info exists optdb($key)]} {
                    set sopts $optdb($key)
                } elseif {$s eq "configure" && [info exists optdb($cmd)]} {
                    set sopts $optdb($cmd)
                }
                set sn [Node [string trim "$cmd $s $syn"] $syn {} $sopts]
                if {[info exists optmode($key)]} {
                    lassign $optmode($key) m f
                    dict set sn mode $m
                    dict set sn fixed $f
                } elseif {$s eq "configure" && [info exists optmode($cmd)]} {
                    lassign $optmode($cmd) m f
                    dict set sn mode $m
                    dict set sn fixed $f
                }
                dict set subs $s $sn
            }
        }
        if {[info exists subcommands($cmd)]} {
            foreach s $subcommands($cmd) {
                if {![dict exists $subs $s]} {
                    dict set subs $s [Node "$cmd $s" {}]
                }
            }
        }
        set opts {}
        set mode leading
        set fixed 0
        if {[info exists widget($cmd)]} {
            set opts [WidgetOpts $cmd]
            set mode trailing
            set fixed 1
        } elseif {[info exists optdb($cmd)]} {
            set opts $optdb($cmd)
        }
        if {[info exists optmode($cmd)]} {
            lassign $optmode($cmd) mode fixed
        }
        set node [Node $label $params $subs $opts $mode $fixed]
        if {$cmd eq "string" && [dict exists $subs is]} {
            dict set node subs is penum [dict create 0 {alnum alpha ascii boolean control digit double entier false graph integer list lower print punct space true upper wideinteger wordchar xdigit}]
        }
    }
    set cache($cmd) $node
    return $node
}

# Node of a widget instance (".w"): its methods; cls may be empty (unknown class).
proc ::tcllsp::Comp::InstanceNode {cls} {
    variable ::tcllsp::widget
    set opts {}
    set methods {}
    if {$cls ne "" && [info exists widget($cls)]} {
        set opts [WidgetOpts $cls]
        set methods [lindex $widget($cls) 1]
    }
    set subs {}
    foreach m $methods {
        dict set subs $m [Node "pathName $m" {}]
    }
    set conf [Node "pathName configure ?-option value ...?" "?-option value ...?" {} $opts trailing 0]
    set cget [Node "pathName cget -option" -option {} $opts leading 0]
    dict set cget names 1
    dict set subs configure $conf
    dict set subs cget $cget
    Node pathName {} $subs
}

# Node of a package record {package P command {...}}.
proc ::tcllsp::Comp::PkgNode {name c} {
    set kind [dict get $c kind]
    set label [PkgLabel $name $c]
    set params [string trim [regsub {^\S+} $label {}]]
    set subs {}
    if {[dict exists $c subcommands]} {
        foreach s [dict get $c subcommands] {
            dict set subs [dict get $s name] [PkgSub $name $s]
        }
    }
    if {[string match *class $kind]} {
        set ctor [expr {[dict exists $c constructor] ? [ArgsText [dict get $c constructor]] : ""}]
        set subs [dict get [ClassCmdNode $name $ctor] subs]
    }
    set opts {}
    foreach o [expr {[dict exists $c options] ? [dict get $c options] : {}}] {
        dict set opts $o [expr {$kind eq "widget" ? "*" : "?"}]
    }
    set fixed [expr {$kind eq "widget" ? 1 : 0}]
    Node $label $params $subs $opts [expr {$kind eq "widget" ? "trailing" : "leading"}] $fixed
}

proc ::tcllsp::Comp::PkgSub {prefix s} {
    set n "$prefix [dict get $s name]"
    set subs {}
    if {[dict exists $s subcommands]} {
        foreach t [dict get $s subcommands] {
            dict set subs [dict get $t name] [PkgSub $n $t]
        }
    }
    set opts {}
    foreach o [expr {[dict exists $s options] ? [dict get $s options] : {}}] {
        dict set opts $o ?
    }
    set args [expr {[dict exists $s args] ? [dict get $s args] : {}}]
    set params [ArgsText $args]
    Node [string trim "$n $params"] $params $subs $opts
}

proc ::tcllsp::Comp::ArgsText {argList} {
    set spec {}
    foreach a $argList {
        if {[dict exists $a default]} {
            lappend spec [list [dict get $a name] [dict get $a default]]
        } else {
            lappend spec [dict get $a name]
        }
    }
    string trim [::tcllsp::Usage {} $spec]
}

proc ::tcllsp::Comp::PkgLabel {name c} {
    set args [expr {[dict exists $c args] ? [dict get $c args] : {}}]
    switch -- [dict get $c kind] {
        proc {return [string trim "$name [ArgsText $args]"]}
        widget {return "$name pathName ?-option value ...?"}
        default {return $name}
    }
}

# Node listing the methods of an object: methods is a list of {name label params}.
proc ::tcllsp::Comp::MethodsNode {methods} {
    set subs {}
    foreach m $methods {
        lassign $m name label params
        dict set subs $name [Node $label $params]
    }
    Node object {} $subs
}

# ------------------------------------------------------------ classes and objects

# The class whose method the cursor is in (the scope only records it for some definitions).
proc ::tcllsp::Comp::ClassAt {proc class} {
    if {$class eq "" && $proc ne ""} {
        set defs [::tcllsp::ProcDefs $proc]
        if {[llength $defs] && [dict exists [lindex $defs 0 1] class]} {
            return [dict get [lindex $defs 0 1] class]
        }
    }
    return $class
}

# The definition of a workspace proc or method: the one of the current document first.
proc ::tcllsp::Comp::ProcDef {a q} {
    if {[dict exists $a procsBy $q]} {
        return [lindex [dict get $a procsBy $q] 0]
    }
    return [lindex [::tcllsp::ProcDefs $q] 0 1]
}

# Methods of a workspace class (qualified name): {name label params}.
proc ::tcllsp::Comp::ClassMethods {q} {
    variable ::tcllsp::ProcIdx
    variable curA
    set out {}
    set seen {}
    set pre ${q}::
    set plen [string length $pre]
    # A class defined in this file is read from this file only (other files may define the same name).
    if {[info exists curA] && [dict exists $curA procsBy $q]} {
        set names [lmap n [dict keys [dict get $curA procsBy]] {expr {[string match ${pre}* $n] ? $n : [continue]}}]
    } else {
        set names [array names ProcIdx ${pre}*]
    }
    foreach n $names {
        set m [string range $n $plen end]
        if {[string first :: $m] >= 0 || [dict exists $seen $m]} {
            continue
        }
        set p [ProcDef $curA $n]
        if {[dict get $p kind] ne "method"} {
            continue
        }
        dict set seen $m 1
        set u [::tcllsp::Usage $m [dict get $p args]]
        lappend out [list $m $u [string trim [regsub {^\S+} $u {}]]]
    }
    lsort -index 0 $out
}

# Superclasses and constructor arguments of a workspace class, read from its definition:
# {supers {names} ctor {params text} hasCtor 0|1}.
proc ::tcllsp::Comp::ClassInfo {q} {
    variable ::tcllsp::Docs
    set supers {}
    set ctor {}
    set has 0
    variable curA
    variable curText
    set src {}
    if {[info exists curA] && [dict exists $curA procsBy $q]} {
        set p [lindex [dict get $curA procsBy $q] 0]
        set src $curText
    } else {
        set defs [::tcllsp::ProcDefs $q]
        if {[llength $defs]} {
            lassign [lindex $defs 0] key p
            set src [dict get $Docs($key) text]
        }
    }
    if {$src ne ""} {
        set body [string range $src [dict get $p start] [dict get $p end]]
        foreach {all names} [regexp -all -inline -- {(?:^|\n)[ \t]*(?:superclass|inherit)[ \t]+([^\n]+)} $body] {
            foreach n [string map {\{ { } \} { }} $names] {
                lappend supers $n
            }
        }
        if {[regexp -indices -- {(?:^|\n)[ \t]*(?:public[ \t]+)?constructor[ \t]+} $body m]} {
            set rest [string range $body [expr {[lindex $m 1] + 1}] end]
            if {![catch {lindex $rest 0} spec] && ![catch {llength $spec}]} {
                set has 1
                set ctor [string trim [::tcllsp::Usage {} $spec]]
            }
        }
    }
    dict create supers $supers ctor $ctor hasCtor $has
}

# {ws qname} or {pkg record} for a class name as written in the file, or {}.
proc ::tcllsp::Comp::ResolveClass {name a ns class} {
    set r [::tcllsp::FindCommand $name $ns $class [dict get $a imports]]
    if {$r ne "" && [lindex $r 1] eq "class"} {
        return [list ws [lindex $r 0]]
    }
    set rec [::tcllsp::Packages::lookup $name]
    if {$rec ne "" && [string match *class [dict get $rec command kind]]} {
        return [list pkg [dict get $rec command]]
    }
    return {}
}

# All methods ({name label params}, own first, then inherited) and the constructor params of a class reference.
proc ::tcllsp::Comp::Collect {ref a depth {seen {}}} {
    set methods {}
    set ctor {}
    set supers {}
    lassign $ref kind v
    if {$kind eq "ws"} {
        set methods [ClassMethods $v]
        set info [ClassInfo $v]
        set ctor [dict get $info ctor]
        foreach sname [dict get $info supers] {
            lappend supers [ResolveClass $sname $a [::tcllsp::NsOf $v] {}]
        }
    } else {
        set cname [dict get $v name]
        if {[dict exists $v methods]} {
            foreach m [dict get $v methods] {
                set args [expr {[dict exists $m args] ? [ArgsText [dict get $m args]] : ""}]
                lappend methods [list [dict get $m name] [string trim "[dict get $m name] $args"] $args]
            }
        }
        if {[dict exists $v constructor]} {
            set ctor [ArgsText [dict get $v constructor]]
        }
        if {[dict exists $v superclasses]} {
            foreach sname [dict get $v superclasses] {
                set rec [::tcllsp::Packages::lookup $sname]
                if {$rec ne ""} {
                    lappend supers [list pkg [dict get $rec command]]
                }
            }
        }
        set v $cname
    }
    if {$depth < 8} {
        foreach sup $supers {
            if {$sup eq "" || [lindex $sup 1] in $seen} {
                continue
            }
            lappend seen [lindex $sup 1]
            lappend methods {*}[lindex [Collect $sup $a [expr {$depth + 1}] $seen] 0]
        }
    }
    set uniq {}
    set names {}
    foreach m $methods {
        if {[lindex $m 0] ni $names} {
            lappend names [lindex $m 0]
            lappend uniq $m
        }
    }
    list $uniq $ctor
}

# Methods of the class named cls as written in the file, with the inherited ones.
proc ::tcllsp::Comp::ClassNode {cls a ns class {extra {}}} {
    set ref [ResolveClass $cls $a $ns $class]
    if {$ref eq ""} {
        return {}
    }
    set methods [lindex [Collect $ref $a 0] 0]
    foreach m [list destroy {*}$extra] {
        if {$m ni [lmap x $methods {lindex $x 0}]} {
            lappend methods [list $m $m {}]
        }
    }
    MethodsNode $methods
}

# The node of a class used as a command: new and create, with the constructor parameters.
proc ::tcllsp::Comp::ClassCmdNode {name ctor} {
    set new [Node [string trim "$name new $ctor"] $ctor]
    set create [Node [string trim "$name create $ctor"] $ctor]
    dict set create skip 1
    Node $name {} [dict create new $new create $create]
}

# The class of the object held by variable var ("set var [Cls new]", "Cls create var", itcl "Cls var"),
# or the widget class when it holds a widget: {oo CLS} / {widget CLS} / {}.
proc ::tcllsp::Comp::ObjectClass {var text offset a ns class} {
    variable ::tcllsp::widget
    if {![regexp {^[A-Za-z0-9_:]+$} $var]} {
        return {}
    }
    set t [string range $text 0 [expr {$offset - 1}]]
    set found {}
    foreach {all c} [regexp -all -inline -- "set\\s+$var\\s+\\\[\\s*(\[A-Za-z0-9_:\]+)\\s+(?:new|create|\\#auto)(?!\[A-Za-z0-9_\])" $t] {
        set found [list oo $c]
    }
    foreach {all c} [regexp -all -inline -- "(\[A-Za-z0-9_:\]+)\\s+create\\s+$var\\M" $t] {
        set found [list oo $c]
    }
    foreach {all c} [regexp -all -inline -- "set\\s+$var\\s+\\\[\\s*(\[A-Za-z0-9_:\]+)\\s+\\." $t] {
        if {[info exists widget($c)]} {
            set found [list widget $c]
        }
    }
    foreach {all c} [regexp -all -inline -- "(\[A-Za-z0-9_:\]+)\\s+\\\$$var\\M" $t] {
        if {[info exists widget($c)]} {
            set found [list widget $c]
        }
    }
    if {$found eq ""} {
        foreach {all c} [regexp -all -inline -- "(\[A-Za-z0-9_:\]+)\\s+$var\\M" $t] {
            set r [::tcllsp::FindCommand $c $ns $class [dict get $a imports]]
            if {$r ne "" && [lindex $r 1] eq "class"} {
                set found [list oo $c]
            }
        }
    }
    return $found
}

# The class of the widget created at path: the command that created it, or {}.
proc ::tcllsp::Comp::WidgetClass {path text offset} {
    variable ::tcllsp::widget
    set re "(?:^|\[\\s\\\[;\x7b\])(\[A-Za-z0-9_:\]+)\\s+[string map {. \\.} $path](?!\[A-Za-z0-9_.\])"
    set cls {}
    foreach {all c} [regexp -all -inline -lineanchor -- $re $text] {
        if {[info exists widget($c)]} {
            set cls $c
        }
    }
    return $cls
}

# ------------------------------------------------------------ resolving a command to a node

# The node to complete for the command cmd, or {}. The result may have consumed leading arguments.
proc ::tcllsp::Comp::Resolve {cmd a text offset ns class} {
    if {[string index $cmd 0] eq "."} {
        return [InstanceNode [WidgetClass $cmd $text $offset]]
    }
    if {[string index $cmd 0] eq "\$"} {
        set oc [ObjectClass [string trimleft $cmd \${}] $text $offset $a $ns $class]
        switch -- [lindex $oc 0] {
            widget {return [InstanceNode [lindex $oc 1]]}
            oo {return [ClassNode [lindex $oc 1] $a $ns $class]}
        }
        return {}
    }
    if {$cmd eq "my" && $class ne ""} {
        return [ClassNode $class $a $ns {} {eval varname variable}]
    }
    set r [::tcllsp::FindCommand $cmd $ns $class [dict get $a imports]]
    if {$r ne ""} {
        switch -- [lindex $r 1] {
            proc - method {return {}}
            class {return [ClassCmdNode $cmd [lindex [Collect [list ws [lindex $r 0]] $a 0] 1]]}
        }
    }
    set node [NodeOf $cmd]
    if {$node ne ""} {
        return $node
    }
    set rec [::tcllsp::Packages::lookup $cmd]
    if {$rec ne ""} {
        return [PkgNode $cmd [dict get $rec command]]
    }
    return {}
}

# ------------------------------------------------------------ completion

proc ::tcllsp::Comp::Canon {o} {
    variable alias
    expr {[dict exists $alias $o] ? [dict get $alias $o] : $o}
}

# Enumerated values of an option spec, or {}.
proc ::tcllsp::Comp::Enum {opt spec} {
    variable ::tcllsp::enumdb
    if {$spec eq "*" || $spec eq "?"} {
        return [expr {[info exists enumdb($opt)] ? $enumdb($opt) : {}}]
    }
    return $spec
}

# Items {label kind detail} for the arguments args (words after the command) and the partial word.
proc ::tcllsp::Comp::NodeItems {node args partial} {
    while {[llength $args] && [dict exists $node subs [lindex $args 0]]} {
        set node [dict get $node subs [lindex $args 0]]
        set args [lrange $args 1 end]
    }
    set items {}
    set subs [dict get $node subs]
    set opts [dict get $node opts]
    set dash [string match -* $partial]
    if {[dict size $subs] && ![llength $args] && !($dash && [dict size $opts])} {
        foreach s [lsort [dict keys $subs]] {
            lappend items [list $s 2 [dict get $subs $s label]]
        }
        return $items
    }
    set fixed [dict get $node fixed]
    set leading [expr {[dict get $node mode] eq "leading"}]
    set expect {}
    set used {}
    set pos 0
    set done 0
    foreach w $args {
        if {$expect ne ""} {
            set expect {}
        } elseif {$w eq "--" && [dict exists $opts --]} {
            lappend used --
            set done 1
        } elseif {[string match -* $w] && [string length $w] > 1 && [dict exists $opts [Canon $w]] && !$done} {
            lappend used [Canon $w]
            set spec [dict get $opts [Canon $w]]
            if {[dict get $node names]} {
                set done 1
            } elseif {$spec ne "" && $spec ne "?"} {
                set expect [list [Canon $w] $spec]
            }
        } else {
            if {$leading && $pos >= $fixed} {
                set done 1
            }
            incr pos
        }
    }
    if {$expect ne ""} {
        foreach v [Enum {*}$expect] {
            lappend items [list $v 20 "[lindex $expect 0] value"]
        }
        return $items
    }
    if {!$done && [dict size $opts] && ($dash || ($leading ? $pos == $fixed : $pos >= $fixed))} {
        foreach o [lsort [dict keys $opts]] {
            if {[Canon $o] in $used} {
                continue
            }
            set spec [dict get $opts $o]
            set enum [Enum $o $spec]
            if {[llength $enum]} {
                set detail "$o [join [lrange $enum 0 5] |][expr {[llength $enum] > 6 ? {|...} : {}}]"
            } elseif {$spec eq "*"} {
                set detail "$o value"
            } else {
                set detail $o
            }
            lappend items [list $o 10 $detail]
        }
        return $items
    }
    if {[dict exists $node penum $pos] && !$dash} {
        foreach v [dict get $node penum $pos] {
            lappend items [list $v 20 "[dict get $node label]"]
        }
    }
    return $items
}

# Replaces the result of CompletionItem list: the LSP completion result, or "" when the cursor is on a command name.
proc ::tcllsp::Comp::Complete {a text offset ns class} {
    variable curA
    variable curText
    set curA $a
    set curText $text
    set p [Parse $text $offset]
    if {$p eq ""} {
        return [json::obj isIncomplete false items [json::arr {}]]
    }
    lassign $p words partial
    if {![llength $words]} {
        return ""
    }
    if {$partial ne "" && [string first [string index $partial 0] "\"\[\x7b\$"] >= 0} {
        return [json::obj isIncomplete false items [json::arr {}]]
    }
    set node [Resolve [lindex $words 0] $a $text $offset $ns $class]
    set items {}
    if {$node ne ""} {
        set items [NodeItems $node [lrange $words 1 end] $partial]
    }
    set rg [::tcllsp::Range $a [expr {$offset - [string length $partial]}] $offset]
    set out {}
    foreach it $items {
        lassign $it label kind detail
        lappend out [::tcllsp::CompletionItem $label $kind $detail {} $rg]
    }
    return [json::obj isIncomplete false items [json::arr $out]]
}

# Items for the commands of the analyzed packages, skipping the labels already in the dict seen.
proc ::tcllsp::Comp::CommandItems {seen seg rg} {
    set out {}
    foreach c [::tcllsp::Packages::commands] {
        lassign $c name kind pkg
        if {[dict exists $seen $name] || ([string first :: $name] >= 0 && [string first :: $seg] < 0)} {
            continue
        }
        lappend out [::tcllsp::CompletionItem $name [expr {[string match *class $kind] ? 7 : 3}] "package $pkg" {} $rg]
    }
    return $out
}

# ------------------------------------------------------------ signature help

# Tokens {text start end} of a parameter text; a ?...? or {...} group is one token.
proc ::tcllsp::Comp::Tokens {text} {
    set toks {}
    set start -1
    set open 0
    foreach r [regexp -all -inline -indices {\S+} $text] {
        lassign $r s e
        set w [string range $text $s $e]
        if {$start < 0} {
            set start $s
            set open 0
        }
        foreach ch [split $w {}] {
            if {$ch eq "\{"} {incr open}
            if {$ch eq "\}"} {incr open -1}
        }
        set q [expr {[string index $w 0] eq "?" && !([string length $w] > 1 && [string index $w end] eq "?")}]
        if {$q} {
            set qopen 1
        }
        if {[info exists qopen] && $qopen} {
            if {[string index $w end] eq "?" && !$q} {
                set qopen 0
            }
        }
        if {$open <= 0 && !([info exists qopen] && $qopen)} {
            lappend toks [list [string range $text $start $e] $start $e]
            set start -1
            unset -nocomplain qopen
        }
    }
    if {$start >= 0} {
        lappend toks [list [string range $text $start end] $start [expr {[string length $text] - 1}]]
    }
    return $toks
}

proc ::tcllsp::Comp::Repeats {tok} {
    expr {[string match *...? $tok] || [string match *... $tok] || $tok eq "args"}
}

# Index of the parameter under the cursor: typed = the words after the name, partial = the word under the cursor.
proc ::tcllsp::Comp::ActiveParam {toks typed partial} {
    set n [llength $toks]
    set p 0
    set skip 0
    foreach w $typed {
        if {$skip} {
            set skip 0
            continue
        }
        set dash [string match -* $w]
        if {$dash} {
            set found -1
            for {set k $p} {$k < $n} {incr k} {
                set t [lindex $toks $k 0]
                if {[string match "\\?$w\\?" $t] || [string match "\\?$w *" $t]} {
                    set found $k
                    break
                }
            }
            if {$found >= 0} {
                set p $found
                set tok [lindex $toks $p 0]
                set skip [expr {[string first " " $tok] > 0}]
                if {![Repeats $tok]} {
                    incr p
                }
                continue
            }
        }
        while {$p < $n && !$dash && [string match {\?-*} [lindex $toks $p 0]]} {
            incr p
        }
        if {$p >= $n} {
            return [expr {$n - 1}]
        }
        set tok [lindex $toks $p 0]
        if {$dash && [string match {\?-*} $tok]} {
            if {[Repeats $tok]} {
                set skip [expr {[string first " " $tok] > 0}]
            } else {
                incr p
                set skip [expr {[string first " " $tok] > 0}]
            }
        } elseif {![Repeats $tok]} {
            incr p
        }
    }
    if {!$skip && ![string match -* $partial]} {
        while {$p < $n && [string match {\?-*} [lindex $toks $p 0]] && ![Repeats [lindex $toks $p 0]]} {
            incr p
        }
    }
    if {$p >= $n} {
        return [expr {[Repeats [lindex $toks end 0]] ? $n - 1 : $n}]
    }
    return $p
}

# {label params consumed} for the command words, or {}. consumed = arguments that are part of the name.
proc ::tcllsp::Comp::SignatureOf {words a text offset ns class} {
    set cmd [lindex $words 0]
    set args [lrange $words 1 end]
    if {[string index $cmd 0] ni {. $}} {
        set r [::tcllsp::FindCommand $cmd $ns $class [dict get $a imports]]
        if {$r ne "" && [lindex $r 1] in {proc method}} {
            set p [ProcDef $a [lindex $r 0]]
            set u [::tcllsp::Usage $cmd [dict get $p args]]
            return [list $u [string trim [regsub {^\S+} $u {}]] 0 0]
        }
    }
    set node [Resolve $cmd $a $text $offset $ns $class]
    if {$node eq ""} {
        return {}
    }
    set label [dict get $node label]
    set params [dict get $node params]
    set consumed 0
    set skip 0
    set objectLike [expr {[string index $cmd 0] in {. $} || $cmd eq "my"}]
    foreach w $args {
        if {![dict exists $node subs $w]} {
            break
        }
        set node [dict get $node subs $w]
        set label [dict get $node label]
        set params [dict get $node params]
        set skip [dict get $node skip]
        incr consumed
    }
    if {$objectLike && !$consumed} {
        return {}
    }
    if {$label eq "" || ($params eq "" && ![dict size [dict get $node opts]] && [string first " " $label] < 0)} {
        return {}
    }
    return [list $label $params $consumed $skip]
}

proc ::tcllsp::Comp::Signature {a text offset ns class} {
    variable curA
    variable curText
    set curA $a
    set curText $text
    set p [Parse $text $offset]
    if {$p eq ""} {
        return null
    }
    lassign $p words partial
    if {![llength $words]} {
        return null
    }
    set sig [SignatureOf $words $a $text $offset $ns $class]
    if {$sig eq ""} {
        return null
    }
    lassign $sig label params consumed skip
    set full $label
    set base [expr {[string length $full] - [string length $params]}]
    set toks [Tokens $params]
    set pj {}
    foreach t $toks {
        lassign $t - s e
        lappend pj [json::obj label [json::arr [list [expr {$base + $s}] [expr {$base + $e + 1}]]]]
    }
    set typed [lrange $words [expr {1 + $consumed + $skip}] end]
    set active [ActiveParam $toks $typed $partial]
    json::obj signatures [json::arr [list [json::obj label [json::str $full] parameters [json::arr $pj]]]] \
        activeSignature 0 activeParameter $active
}
