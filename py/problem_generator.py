"""
学習用の計算問題を生成する、純粋な計算ロジック。

このファイルはTkinter(画面表示)に一切依存しない。
「configの条件から、問題の数値リストを作る」という計算だけを行うため、
GUIなしで単体テストしたり、将来Webアプリ化する際にもそのまま流用できる。

==== 作問の流れ(1問ぶん) ====
1. 骨組みを作る(build_skeleton)
     ・符号 ......... 引き算の項の数と位置(割合・先頭/末尾の可否・連続の上限を厳守)
     ・桁数 ......... 各項の桁数(範囲の全桁を必ず含める/最小・最大のみ保証)
     ・先頭の数字 ... 同じ桁数の項どうしで、最上位の数字が重ならないように割り当てる(切り替え可)
2. 骨組みに沿って、各項の数字を引く(draw_all_terms)
     ・同じ数字が隣り合わない/1つ飛ばし・3つ飛ばしで並ばない
     ・1つの項の中で同じ数字を出せる回数の上限(桁数が多いほど緩くなる)
3. 出来上がった問題を problem_metrics.analyze_problem() で測り、条件に合うか判定する
     ・途中経過が負になる回数、答えの正負、繰り上がり・繰り下がりの階級 など
4. 条件に合わなければ、1つの項の数字だけを引き直して改善を試みる(山登り)。
   それでもだめなら骨組みから作り直す。
5. 制限時間内に完全に合う問題が作れなければ、一番近いものを採用して
   「どの条件が満たせなかったか」を記録する(妥協生成)。

骨組みの段階で守れる条件(1の部分)は必ず守り、判定が必要な条件(3の部分)だけを
試行錯誤で満たす。これにより、条件を増やしても「全部まとめて偶然合うのを待つ」
ことにならない。

==== configのキー ====
必須:
    MAX, MIN: 桁数の範囲
    UNIT:     口数(1問あたりの項の数)
    SUB:      1=加算 / 0=加減算 / -1=マイナス算
    NUM:      生成する問題数
任意(省略時は括弧内の既定値):
    NEGATIVE_RATIO:       引き算の項の割合(%)。None=口数の AUTO_NEGATIVE_RATIO_MIN〜MAX %からランダム
    AUTO_NEGATIVE_RATIO_MIN/MAX: NEGATIVE_RATIOがNoneのときの割合の範囲(%)(20/40)
    MAX_CONSECUTIVE_NEGATIVES:   引き算の項が連続してよい最大数(2)
    ALLOW_NEGATIVE_FIRST: 先頭の項を引き算にしてよいか(False)。マイナス算のみ有効
    ALLOW_NEGATIVE_LAST:  末尾の項を引き算にしてよいか(False)
    CROSSINGS_MIN/MAX:    「正からマイナスへ変わる回数」の範囲。マイナス算のみ有効
                          (MIN=1、MAX=None=上限なし)
    FINAL_SIGN:           答えの正負 "positive"/"negative"/"any"。"negative"と"any"は
                          マイナス算のみ有効(マイナス算は"any"、それ以外は"positive")
    DIGIT_COVERAGE:       "all"=範囲の全桁数を必ず含める / "ends"=最小・最大のみ保証("all")
    SAME_DIGIT_MODE:      "strict"=同じ数字の出現上限を必ず守る / "loose"=守れなければ緩める("strict")
    SAME_DIGIT_CAP:       1つの項で同じ数字を出せる回数の上限(固定値)。None=桁数と余裕から自動
    SAME_DIGIT_MARGIN:    自動のときの「余裕」(3)。上限は ⌈(桁数+余裕)÷10⌉ 回になり、
                          既定の3では 1〜7桁:1回、8〜17桁:2回、18〜27桁:3回。
                          余裕が小さいほど数字が散らばるが、上限いっぱいまで使う項では
                          読み終える前に末尾の桁が確定しやすくなる(0なら 10桁は0〜9を1回ずつ使い、
                          9桁読んだ時点で最後の1桁が決まってしまう)。SAME_DIGIT_CAPを指定すると無視される
    LEADING_DIGIT_BY_LENGTH:      同じ桁数の項どうしで、最上位の数字を重ねない(True)
    LEADING_DIGIT_AVOID_PREVIOUS: 直前の項と最上位の数字をできるだけ重ねない(True)
    CROSS_TERM_DIGIT_RULE:        項をまたぐ並びも制限する(True)。前の項の末尾と次の項の2桁目、
                                  末尾と次の項の先頭が同じにならないようにする
    CROSSING_DEPTH:       正から負へ変わる引き算の大きさ。マイナス算のみ有効("same")
                          "same"=引く数の桁数を、それまでの合計の桁数までにする(1234−9999 は良いが、
                                 1234−10000 は作らない)
                          "digits"=引く数の桁数を、それまでの合計の桁数+1まで(1234−12345678のような、
                                   負になって当然の問題を減らす。12月22日より前の既定)
                          "shallow"=負になった直後の値の大きさを、直前の合計以下にする(ぎりぎり負になる)
                          "any"=制限しない(12月18日より前の作り方)
    COMPLEMENT_EXTENSION: マイナスの間の引き算で、補数を伸ばして(借りる位を上へ伸ばして)よいか。
                          マイナス算のみ有効("forbid")。マイナスになるときは、引く数のいちばん上の
                          1つ上の位から1を借りる。"forbid"=マイナスの間は、合計の大きさが借りた位を
                          超えない(−1180−9000 のような問題を作らない)/"allow"=伸ばしてもよい
                          (12月20日より前の作り方)
    CARRY_LEVEL:          繰り上がり・繰り下がりの回数階級 "low"/"mid"/"high"/None(指定なし)
    SEQ_MIN/MAX:          連続(隣り合う桁で続けて10を使う)の最長の範囲(桁数)。None=指定なし。
                          足す・引くのうち長い方で見る。長さは2以上だけを数えるので、SEQ_MAX=1なら連続なし
    BURST_MIN/MAX:        一括(1回の操作で繰り上がり・繰り下がりが伝わる)の最長の範囲(同上)
    ALLOW_RELAXED:        条件を満たせないとき、一番近い問題で妥協してよいか(True)
    TIME_LIMIT_SECONDS:   1問あたりの作問に使ってよい時間(3.0秒)

答えが0になる問題は、どの設定でも作らない(0は符号がないので、答えの正負の練習にならないため)。
途中経過が0になるのは「負ではない」扱いで、許容する。
"""

import random
import statistics
import time
from functools import lru_cache

import problem_metrics


#1問あたり、骨組みを作り直せる回数の上限。実際には時間(TIME_LIMIT_SECONDS)の方が先に尽きることが多い
#(can_cross_within_depth()で飛ばした骨組みも数えるので、大きめにしておく)
MAX_SKELETON_ATTEMPTS=1000000

#引き算の項が連続してよい最大数の既定値(configのMAX_CONSECUTIVE_NEGATIVESで変えられる)
MAX_CONSECUTIVE_NEGATIVES=2

#1つの項の数字を引くとき、行き止まりになった場合にやり直せる回数
DIGIT_DRAW_RETRIES=30

#SAME_DIGIT_MODEが"loose"のとき、出現上限を最大でいくつまで緩めてよいか(+何回まで)
MAX_CAP_RELAXATION=10

#繰り上がり階級の境目を決めるために、「繰り上がりを最小にする/最大にする」狙いで何問ずつ試作するか
CARRY_SPAN_SAMPLE_COUNT=8

#上の試作1問あたりにかける時間(秒)。山登りは短時間で頭打ちになるので、短くてよい
CARRY_SPAN_TIME_SECONDS=0.05

#省略されたconfigキーの既定値
DEFAULT_CONFIG_VALUES={
    "NEGATIVE_RATIO":None,
    "AUTO_NEGATIVE_RATIO_MIN":20,
    "AUTO_NEGATIVE_RATIO_MAX":40,
    "MAX_CONSECUTIVE_NEGATIVES":MAX_CONSECUTIVE_NEGATIVES,
    "LEADING_DIGIT_BY_LENGTH":True,
    "LEADING_DIGIT_AVOID_PREVIOUS":True,
    "CROSS_TERM_DIGIT_RULE":True,
    "ALLOW_NEGATIVE_FIRST":False,
    "ALLOW_NEGATIVE_LAST":False,
    "CROSSINGS_MIN":None,
    "CROSSINGS_MAX":None,
    "FINAL_SIGN":None,
    "CROSSING_DEPTH":"same",
    "COMPLEMENT_EXTENSION":"forbid",
    "DIGIT_COVERAGE":"all",
    "SAME_DIGIT_MODE":"strict",
    "SAME_DIGIT_CAP":None,
    "SAME_DIGIT_MARGIN":3,
    "CARRY_LEVEL":None,
    "SEQ_MIN":None,
    "SEQ_MAX":None,
    "BURST_MIN":None,
    "BURST_MAX":None,
    "ALLOW_RELAXED":True,
    "TIME_LIMIT_SECONDS":3.0,
}

#妥協生成のとき、満たせなかった条件を人に伝えるための表示名
RELAX_LABELS={
    "negative_steps":"途中経過が負にならない条件",
    "negative_crossings":"正から負へ変わる回数",
    "final_sign":"答えの正負",
    "final_zero":"答えが0にならない条件",
    "carry_level":"繰り上がり・繰り下がりの回数階級",
    "run_seq":"連続の最長",
    "run_burst":"一括の最長",
    "crossing_depth":"負になる引き算の大きさ",
    "complement_extension":"負の間に補数を伸ばさない条件",
}

#連続・一括の最長を指定する項目と、玉の動きの指標での名前・満たせなかった条件の名前・画面での名前
RUN_CONDITIONS=(
    ("SEQ_MIN","SEQ_MAX","seq","run_seq","連続"),
    ("BURST_MIN","BURST_MAX","burst","run_burst","一括"),
)

RUN_CONDITION_KEYS=tuple(key for condition in RUN_CONDITIONS for key in condition[:2])

#CROSSING_DEPTHの選び方
CROSSING_DEPTHS=("any","digits","same","shallow")


class ProblemGenerationError(Exception):
    """指定された条件で、問題を生成できなかったときに送出する"""
    pass


#==============================
# 設定の整理・事前チェック
#==============================

def normalize_config(config):
    """画面などから渡されたconfigに、省略された項目の既定値を補い、
    モードごとに意味のない項目を整理した「内部用の設定(settings)」を返す。
    元のconfigは書き換えない(記録にはユーザーが指定した元のconfigを残すため)。"""
    settings=dict(DEFAULT_CONFIG_VALUES)
    for key in DEFAULT_CONFIG_VALUES:
        if key in config:
            settings[key]=config[key]

    settings["MAX"]=max(config["MAX"],config["MIN"])
    settings["MIN"]=min(config["MAX"],config["MIN"])
    settings["UNIT"]=config["UNIT"]
    settings["SUB"]=config["SUB"]
    settings["NUM"]=config["NUM"]

    if settings["SUB"]==-1:
        #マイナス算: 「正から負へ変わる回数」は最低1回、答えの正負は指定なし、が既定
        if settings["CROSSINGS_MIN"] is None:
            settings["CROSSINGS_MIN"]=1
        if settings["FINAL_SIGN"] is None:
            settings["FINAL_SIGN"]="any"
    else:
        #加算・加減算: 途中経過は負にならず、答えも正になるので、これらの設定は意味を持たない。
        #先頭を引き算にすると最初から負になってしまうので、先頭の引き算も認めない。
        settings["CROSSINGS_MIN"]=0
        settings["CROSSINGS_MAX"]=0
        settings["FINAL_SIGN"]="positive"
        settings["ALLOW_NEGATIVE_FIRST"]=False
        settings["CROSSING_DEPTH"]="any"
        settings["COMPLEMENT_EXTENSION"]="allow"

    if needs_wider_depth(settings):
        settings["CROSSING_DEPTH"]="digits"

    return settings


def needs_wider_depth(settings):
    """「同じ桁数まで」(CROSSING_DEPTH="same")では、負になる問題を作れない条件か。
    3口で末尾を引き算にしないと、負にできるのは2口目だけになる。桁数が3種類以上あると、隣り合う項は
    違う桁数になるので、1口目と同じ桁数の数は引けず、負にならない。このときだけ「桁の差1まで」で作る。"""
    return (
        settings["CROSSING_DEPTH"]=="same" and settings["UNIT"]==3
        and not settings["ALLOW_NEGATIVE_LAST"]
        and settings["MAX"]-settings["MIN"]>=2
    )


def max_negative_count(unit_count,allow_first,allow_last,max_run=MAX_CONSECUTIVE_NEGATIVES):
    """引き算にできる項の数の上限を返す。
    引き算にしてよい範囲(先頭・末尾を除くかどうかで決まる)の中で、
    「max_run個を超えて連続させない」ルールを守ると、範囲の長さL に対して L − L//(max_run+1) 個が最大
    (例: max_run=2、L=5 なら「引・引・足・引・引」で4個)。"""
    available_length=unit_count
    if not allow_first:
        available_length-=1
    if not allow_last:
        available_length-=1
    if available_length<=0:
        return 0
    return available_length-available_length//(max_run+1)


def check_config(config):
    """条件の矛盾・実現不可能な組み合わせを、生成を始める前に調べる。
    戻り値: (errors,warnings)  どちらも日本語メッセージのリスト。
    errorsがあれば、その条件では問題を作れない。warningsは「動くが、指定通りにはならない」注意。"""
    settings=normalize_config(config)
    errors=[]
    warnings=[]

    unit_count=settings["UNIT"]
    sub_mode=settings["SUB"]

    if settings["NUM"]<=0:
        errors.append("問題数は1以上にしてください")
    if settings["MIN"]<=0:
        errors.append("桁数は1以上にしてください")
    if unit_count<2:
        errors.append("口数は2以上にしてください")
    if sub_mode not in (1,0,-1):
        errors.append("計算モードが不正です")
    if settings["DIGIT_COVERAGE"] not in ("all","ends"):
        errors.append("桁数範囲の指定(DIGIT_COVERAGE)は all か ends にしてください")
    if settings["SAME_DIGIT_MODE"] not in ("strict","loose"):
        errors.append("同じ数字の制限(SAME_DIGIT_MODE)は strict か loose にしてください")
    if settings["CARRY_LEVEL"] not in (None,"low","mid","high"):
        errors.append("繰り上がり階級(CARRY_LEVEL)は low / mid / high / None のいずれかにしてください")
    if settings["CROSSING_DEPTH"] not in CROSSING_DEPTHS:
        errors.append("負になる引き算の大きさ(CROSSING_DEPTH)は any / digits / same / shallow のいずれかにしてください")
    if settings["COMPLEMENT_EXTENSION"] not in ("forbid","allow"):
        errors.append("補数の伸ばし(COMPLEMENT_EXTENSION)は forbid か allow にしてください")
    if settings["FINAL_SIGN"] not in ("positive","negative","any"):
        errors.append("答えの正負(FINAL_SIGN)は positive / negative / any のいずれかにしてください")
    cap=settings["SAME_DIGIT_CAP"]
    if cap is not None and cap<1:
        errors.append("同じ数字の出現上限は1以上にしてください")
    if settings["SAME_DIGIT_MARGIN"]<0:
        errors.append("同じ数字の出現上限の余裕は0以上にしてください")

    ratio=settings["NEGATIVE_RATIO"]
    if ratio is not None and not (0<=ratio<=100):
        errors.append("引き算の割合は0〜100(%)にしてください")
    auto_low=settings["AUTO_NEGATIVE_RATIO_MIN"]
    auto_high=settings["AUTO_NEGATIVE_RATIO_MAX"]
    if not (0<=auto_low<=100 and 0<=auto_high<=100):
        errors.append("自動のときの引き算の割合は0〜100(%)にしてください")
    elif auto_low>auto_high:
        errors.append("自動のときの引き算の割合は、最小を最大以下にしてください")
    if not (isinstance(settings["MAX_CONSECUTIVE_NEGATIVES"],int) and settings["MAX_CONSECUTIVE_NEGATIVES"]>=1):
        errors.append("引き算の連続の上限は1以上の整数にしてください")

    if errors:
        #以降のチェックは、上のような基本的な値が正しいことを前提にしているので、ここで打ち切る
        return errors,warnings

    if config.get("FINAL_SIGN")=="negative" and sub_mode!=-1:
        errors.append("答えをマイナスにできるのは、マイナス算のときだけです")

    feasible_negatives=max_negative_count(
        unit_count,settings["ALLOW_NEGATIVE_FIRST"],settings["ALLOW_NEGATIVE_LAST"],
        settings["MAX_CONSECUTIVE_NEGATIVES"]
    )

    if sub_mode<1:
        if feasible_negatives<1:
            errors.append(
                "この口数では引き算にできる項がありません。口数を増やすか、"
                "先頭・末尾を引き算にできる設定にしてください"
            )
        elif ratio is not None and ratio==0:
            errors.append("加減算・マイナス算では、引き算の割合を0%にできません")
        elif ratio is not None and int(unit_count*ratio/100+0.5)>feasible_negatives:
            max_ratio=int(100*feasible_negatives/unit_count)
            warnings.append(
                f"引き算の割合{ratio}%は、この口数・設定では実現できません"
                f"(引き算は最大{feasible_negatives}口=約{max_ratio}%まで)。最大に近い値で作ります"
            )

    if sub_mode==-1 and not errors:
        if settings["CROSSINGS_MIN"]>feasible_negatives:
            errors.append(
                f"「正から負に変わる回数」{settings['CROSSINGS_MIN']}回以上は、"
                f"この口数・設定(引き算は最大{feasible_negatives}口)では実現できません"
            )
        maximum=settings["CROSSINGS_MAX"]
        if maximum is not None and maximum<settings["CROSSINGS_MIN"]:
            errors.append("「正から負に変わる回数」の最大は、最小以上にしてください")

        if config.get("CROSSING_DEPTH",DEFAULT_CONFIG_VALUES["CROSSING_DEPTH"])=="same" \
                and settings["CROSSING_DEPTH"]!="same":
            warnings.append("3口では、負に変わる引き算を「同じ桁数まで」にできないため、「桁の差1まで」で作ります")

    #連続は1つの項の中で続くので、項の桁数まで。一括は合計の桁の上を伝わるので、合計の桁数まで
    #(負にならないときは、いちばん上の桁へ伝わったところで終わるので、それより1つ少ない)
    total_digits=len(str(unit_count*(10**settings["MAX"]-1)))
    longest_possible={"seq":settings["MAX"],"burst":total_digits if sub_mode==-1 else total_digits-1}
    for min_key,max_key,kind,_,label in RUN_CONDITIONS:
        shortest,longest=settings[min_key],settings[max_key]
        if shortest is not None and shortest>longest_possible[kind]:
            errors.append(f"{label}の最長{shortest}桁以上は、この桁数では実現できません(最大{longest_possible[kind]}桁)")
        if shortest is not None and longest is not None and shortest>longest:
            errors.append(f"「{label}の最長」は、下限を上限以下にしてください")

    range_size=settings["MAX"]-settings["MIN"]+1
    if settings["DIGIT_COVERAGE"]=="all" and range_size>unit_count:
        warnings.append(
            f"口数{unit_count}が桁数の種類数{range_size}より少ないため、"
            "全桁を含めることができません。最小桁と最大桁を必ず含め、ほかは同じ桁数を重ねずに選びます"
        )

    return errors,warnings


#==============================
# 骨組みを作る: 符号
#==============================

@lru_cache(maxsize=None)
def count_sign_patterns(positions_left,negatives_left,current_run,max_run):
    """残りpositions_left個の位置に、引き算をnegatives_left個、
    「連続がmax_runを超えない」ように並べる方法の数を返す。
    current_runは、直前までに引き算が何個連続しているか。
    build_sign_patternが、全パターンから偏りなく選ぶために使う。"""
    if negatives_left<0:
        return 0
    if positions_left==0:
        return 1 if negatives_left==0 else 0

    total=count_sign_patterns(positions_left-1,negatives_left,0,max_run)
    if current_run<max_run:
        total+=count_sign_patterns(positions_left-1,negatives_left-1,current_run+1,max_run)
    return total


def build_sign_pattern(unit_count,negative_count,allow_first,allow_last,max_run=MAX_CONSECUTIVE_NEGATIVES):
    """各項の符号(足し算=1、引き算=-1)のリストを作る。
    引き算はちょうどnegative_count個で、連続はmax_run個まで。
    先頭・末尾は、allow_first/allow_lastがFalseなら必ず足し算にする。

    以前は「ランダムに置いてみて、ルール違反ならやり直す」方式で、割合が高いと
    永遠に終わらない可能性があった。ここでは、条件を満たす並べ方の数を数えながら
    1つずつ決めるので、negative_countがmax_negative_count以下なら、必ず1回で作れる。"""
    signs=[1]*unit_count
    start=0 if allow_first else 1
    end=unit_count if allow_last else unit_count-1   #endは含まない

    negatives_left=negative_count
    current_run=0
    for position in range(start,end):
        positions_left_after=end-position-1
        ways_positive=count_sign_patterns(positions_left_after,negatives_left,0,max_run)
        ways_negative=0
        if negatives_left>0 and current_run<max_run:
            ways_negative=count_sign_patterns(
                positions_left_after,negatives_left-1,current_run+1,max_run
            )

        if random.randrange(ways_positive+ways_negative)<ways_negative:
            signs[position]=-1
            negatives_left-=1
            current_run+=1
        else:
            current_run=0

    return signs


def choose_negative_count(settings,feasible_negatives):
    """この1問で、引き算の項を何個にするかを決める。"""
    unit_count=settings["UNIT"]
    if settings["SUB"]==1:
        return 0

    ratio=settings["NEGATIVE_RATIO"]
    if ratio is not None:
        negative_count=int(unit_count*ratio/100+0.5)
    else:
        #割合が指定されていないときは、口数のAUTO_NEGATIVE_RATIO_MIN〜MAX %(既定20〜40%)からランダムに決める
        low=max(1,unit_count*settings["AUTO_NEGATIVE_RATIO_MIN"]//100)
        high=max(low,unit_count*settings["AUTO_NEGATIVE_RATIO_MAX"]//100)
        negative_count=random.randint(low,high)

    #加減算・マイナス算は「引き算を含む」ので、割合が小さくても最低1個は引き算にする
    negative_count=max(1,negative_count)
    return min(negative_count,feasible_negatives)


#==============================
# 骨組みを作る: 桁数・先頭の数字
#==============================

def assign_term_lengths(unit_count,digit_min,digit_max,coverage):
    """各項の桁数のリストを作る。
    coverageが"all"で、口数が桁数の種類数以上なら、範囲内の全桁数を必ず1回以上使う。
    coverageが"all"で口数が足りないときは、最小桁・最大桁を必ず使い、残りの口は、まだ出ていない
    桁数から選ぶ(どの桁数も1回まで。9〜19桁の10口なら、11種類のうち10種類が出る)。
    coverageが"ends"のときは、最小桁・最大桁だけを必ず使う。
    残りの項は範囲内から選ぶが、できるだけ隣り合う項と同じ桁数にならないようにする
    (2種類しかない場合など、避けられないときは諦めて同じ桁数も許す)。"""
    if digit_min==digit_max:
        return [digit_max]*unit_count

    all_lengths=list(range(digit_min,digit_max+1))
    if coverage=="all" and unit_count>=len(all_lengths):
        required_lengths=all_lengths
    elif coverage=="all" and unit_count>2:
        required_lengths=[digit_min,digit_max]+random.sample(all_lengths[1:-1],unit_count-2)
    else:
        required_lengths=[digit_min,digit_max]

    slots=list(range(unit_count))
    random.shuffle(slots)

    term_lengths=[None]*unit_count
    for required_length,slot in zip(required_lengths,slots):
        term_lengths[slot]=required_length

    for slot in slots[len(required_lengths):]:
        neighbor_lengths=set()
        if slot>0:
            neighbor_lengths.add(term_lengths[slot-1])
        if slot<unit_count-1:
            neighbor_lengths.add(term_lengths[slot+1])
        candidates=[length for length in all_lengths if length not in neighbor_lengths]
        if not candidates:
            candidates=all_lengths
        term_lengths[slot]=random.choice(candidates)

    return term_lengths


def assign_leading_digits(term_lengths,by_length=True,avoid_previous=True):
    """各項の最上位の数字(1〜9)を割り当てる。
    同じ桁数の項どうしでは、最上位の数字が重ならないようにする
    (例: 724万…と758万…のような、先頭が同じ7の数字を同じ問題に出さない)。
    同じ桁数の項が10個以上あって9通りでは足りないときは、
    9種類を一巡するごとに、各数字を均等に再利用する。
    また、直前の項の先頭の数字とも、できるだけ重ならないようにする。
    by_length=Falseなら同じ桁数どうしの重複を許し(1〜9から選ぶ)、
    avoid_previous=Falseなら直前の項との重複も気にしない。"""
    usage_by_length={}
    leading_digits=[]

    for length in term_lengths:
        usage=usage_by_length.setdefault(length,{digit:0 for digit in range(1,10)})
        if by_length:
            least_used=min(usage.values())
            candidates=[digit for digit in range(1,10) if usage[digit]==least_used]
        else:
            candidates=list(range(1,10))

        #同じ桁数での重複回避が最優先。直前の項と重ならないようにするのは、
        #それを守れる余地があるときだけ
        if avoid_previous and leading_digits and leading_digits[-1] in candidates and len(candidates)>1:
            candidates.remove(leading_digits[-1])

        chosen=random.choice(candidates)
        usage[chosen]+=1
        leading_digits.append(chosen)

    return leading_digits


def build_skeleton(settings,feasible_negatives):
    """1問ぶんの骨組み(符号・各項の桁数・各項の最上位の数字)を作る。"""
    unit_count=settings["UNIT"]
    negative_count=choose_negative_count(settings,feasible_negatives)
    signs=build_sign_pattern(
        unit_count,negative_count,
        settings["ALLOW_NEGATIVE_FIRST"],settings["ALLOW_NEGATIVE_LAST"],
        settings["MAX_CONSECUTIVE_NEGATIVES"]
    )
    term_lengths=assign_term_lengths(
        unit_count,settings["MIN"],settings["MAX"],settings["DIGIT_COVERAGE"]
    )
    leading_digits=assign_leading_digits(
        term_lengths,settings["LEADING_DIGIT_BY_LENGTH"],settings["LEADING_DIGIT_AVOID_PREVIOUS"]
    )
    return {"signs":signs,"term_lengths":term_lengths,"leading_digits":leading_digits}


#==============================
# 数字を引く
#==============================

def calc_same_digit_cap(term_length,settings):
    """1つの項の中で、同じ数字を出してよい最大回数。
    SAME_DIGIT_CAPが指定されていればそれを、なければ桁数と余裕から自動で決める。

    自動では ⌈(桁数+余裕)÷10⌉ 回。10種類の数字(0〜9)を上限回数ずつ使い切る枠は
    10×上限回数 個あるので、「枠の数 − 桁数」が使わずに残る枠の数になる。
    これが小さい(0に近い)と、読み進めるほど残りの候補が絞られ、末尾の桁が推測できてしまう。
    余裕を足すことで、最後の桁を置く時点でも使える枠が「余裕+1」個以上残るようにしている。
        余裕3(既定): 1〜7桁:1回、8〜17桁:2回、18〜27桁:3回
        余裕0:        1〜10桁:1回、11〜20桁:2回、21〜30桁:3回(旧仕様。10桁は末尾が確定する)"""
    fixed_cap=settings["SAME_DIGIT_CAP"]
    if fixed_cap is not None:
        return fixed_cap
    return (term_length+settings["SAME_DIGIT_MARGIN"]+9)//10


def try_draw_term_digits(length,leading_digit,previous_last_digit,
                         next_leading_digit,next_second_digit,cap):
    """1つの項の数字を、最上位から順に1回だけ引いてみる。行き止まりになったらNoneを返す。

    守るルール:
        ・直前の数字と同じにしない(55のような並びを避ける)
        ・1つ飛ばした数字と同じにしない(404のような並びを避ける)
        ・3つ飛ばした数字と同じにしない(12341のような並びを避ける)
        ・同じ数字はcap回までしか使わない
    項をまたぐ並びについても、次の点を守る:
        ・2桁目は、前の項の末尾の数字(previous_last_digit)とも重ならない
        ・末尾の数字は、次の項の先頭(next_leading_digit)・2桁目(next_second_digit)と重ならない
        (どちらも、その項が存在しないときはNone)
    候補が複数あるときは、まだ使っていない回数が多い数字ほど選ばれやすくして、
    後半で候補が尽きにくいようにしている。"""
    digits=[leading_digit]
    used_counts=[0]*10
    used_counts[leading_digit]=1

    for position in range(1,length):
        excluded=set()
        excluded.add(digits[-1])
        if position>=4:
            excluded.add(digits[-4])
        if position>=2:
            excluded.add(digits[-2])
        elif previous_last_digit is not None:
            excluded.add(previous_last_digit)
        if position==length-1:
            if next_leading_digit is not None:
                excluded.add(next_leading_digit)
            if next_second_digit is not None:
                excluded.add(next_second_digit)

        candidates=[
            digit for digit in range(10)
            if digit not in excluded and used_counts[digit]<cap
        ]
        if not candidates:
            return None

        weights=[cap-used_counts[digit] for digit in candidates]
        chosen=random.choices(candidates,weights)[0]
        digits.append(chosen)
        used_counts[chosen]+=1

    return digits


def draw_term_digits(length,leading_digit,previous_last_digit,
                     next_leading_digit,next_second_digit,base_cap,is_loose):
    """1つの項の数字を引く。行き止まりになったら、DIGIT_DRAW_RETRIES回までやり直す。
    それでもだめで、is_loose(SAME_DIGIT_MODEが"loose")なら、出現上限を1ずつ緩めて再挑戦する。
    strictなら、上限を守れなかったことになるのでNoneを返す。"""
    if length==1:
        return [leading_digit]

    relaxation_steps=MAX_CAP_RELAXATION+1 if is_loose else 1
    for relaxation in range(relaxation_steps):
        cap=base_cap+relaxation
        for _ in range(DIGIT_DRAW_RETRIES):
            digits=try_draw_term_digits(
                length,leading_digit,previous_last_digit,
                next_leading_digit,next_second_digit,cap
            )
            if digits is not None:
                return digits
    return None


def draw_all_terms(skeleton,settings):
    """骨組みに沿って、全項の数字を左から順に引く。
    戻り値: 各項の数字のリスト(例: [[7,2,4],[5,8],...])。どこかで行き止まりになればNone。"""
    unit_count=settings["UNIT"]
    is_loose=(settings["SAME_DIGIT_MODE"]=="loose")
    cross_term=settings["CROSS_TERM_DIGIT_RULE"]   #Falseなら、項をまたぐ並びは制限しない
    term_lengths=skeleton["term_lengths"]
    leading_digits=skeleton["leading_digits"]

    digits_per_term=[]
    for term_index in range(unit_count):
        previous_last_digit=digits_per_term[-1][-1] if digits_per_term and cross_term else None
        next_leading_digit=(
            leading_digits[term_index+1] if term_index+1<unit_count and cross_term else None
        )
        digits=draw_term_digits(
            term_lengths[term_index],leading_digits[term_index],
            previous_last_digit,next_leading_digit,None,
            calc_same_digit_cap(term_lengths[term_index],settings),is_loose
        )
        if digits is None:
            return None
        digits_per_term.append(digits)

    return digits_per_term


def make_terms(digits_per_term,signs):
    """各項の数字のリストと符号から、符号付きの整数(項)のリストを作る。"""
    return [
        int("".join(str(digit) for digit in digits))*sign
        for digits,sign in zip(digits_per_term,signs)
    ]


#==============================
# 条件の判定
#==============================

def evaluate_candidate(terms,settings,carry_band):
    """作った問題が、判定が必要な条件を満たしているかを測り、
    「どれだけ外れているか」の点数と、満たせなかった条件の名前を返す。
    点数が0なら、すべての条件を満たしている。数字が小さいほど条件に近い。

    戻り値: (点数, 満たせなかった条件名のリスト)
    条件名は RELAX_LABELS のキー。"""
    metrics=problem_metrics.analyze_problem(terms,count_carries=carry_band is not None)
    score=0
    failed=[]
    sub_mode=settings["SUB"]

    if sub_mode==0:
        #加減算: 途中経過が一度も負にならない。負になった時点の数だけ点数を加える
        if metrics["negative_steps"]>0:
            score+=metrics["negative_steps"]
            failed.append("negative_steps")
    elif sub_mode==-1:
        #マイナス算: 一度は途中経過が負になる
        if metrics["negative_steps"]==0:
            score+=1
            failed.append("negative_steps")

        depth_errors=count_deep_crossings(terms,settings["CROSSING_DEPTH"])
        if depth_errors:
            score+=depth_errors
            failed.append("crossing_depth")

        if settings["COMPLEMENT_EXTENSION"]=="forbid":
            extensions=problem_metrics.count_complement_extensions(terms)
            if extensions:
                score+=extensions
                failed.append("complement_extension")

        crossings=metrics["negative_crossings"]
        crossings_min=settings["CROSSINGS_MIN"]
        crossings_max=settings["CROSSINGS_MAX"]
        if crossings<crossings_min:
            score+=crossings_min-crossings
            failed.append("negative_crossings")
        elif crossings_max is not None and crossings>crossings_max:
            score+=crossings-crossings_max
            failed.append("negative_crossings")

    final_total=metrics["final_total"]
    if final_total==0:
        score+=1
        failed.append("final_zero")
    else:
        wanted_sign=settings["FINAL_SIGN"]
        if (wanted_sign=="positive" and final_total<0) or \
                (wanted_sign=="negative" and final_total>0):
            score+=1
            failed.append("final_sign")

    if any(settings[key] is not None for condition in RUN_CONDITIONS for key in condition[:2]):
        moves=problem_metrics.analyze_bead_moves(terms)
        for min_key,max_key,kind,name,_ in RUN_CONDITIONS:
            error=run_length_error(moves,kind,settings[min_key],settings[max_key])
            if error:
                score+=error
                failed.append(name)

    if carry_band is not None:
        carry_total=metrics["carry_borrow_total"]
        band_low,band_high=carry_band
        if carry_total<band_low:
            score+=band_low-carry_total
            failed.append("carry_level")
        elif band_high is not None and carry_total>band_high:
            score+=carry_total-band_high
            failed.append("carry_level")

    return score,failed


def run_length_error(moves,kind,shortest,longest):
    """連続(kind="seq")・一括("burst")の最長が、条件からどれだけ外れているか(0なら満たしている)。
    movesはproblem_metrics.analyze_bead_moves()の結果。長さは2以上だけを数え、1つもなければ0とみなす。"""
    lengths={}   #長さ -> 回数(足す・引くの合計)
    for side in ("add","sub"):
        for length_text,count in moves[side][kind].items():
            lengths[int(length_text)]=lengths.get(int(length_text),0)+count
    error=0
    if shortest is not None and shortest>=2:
        error+=max(0,shortest-max(lengths,default=1))
    if longest is not None:
        #長すぎるものが1つでも減れば近づいたとみなせるよう、はみ出した長さをすべて足す
        error+=sum((length-max(1,longest))*count for length,count in lengths.items() if length>longest)
    return error


def count_deep_crossings(terms,depth):
    """正から負へ変わる引き算のうち、CROSSING_DEPTHの条件より大きいものの数。
    "same": 引く数の桁数が、それまでの合計の桁数より多い(1234−9999 は良いが、1234−10000 は数える)
    "digits": 引く数の桁数が、それまでの合計の桁数より2桁以上多い(1234−12345 は良いが、1234−123456 は数える)
    "shallow": 負になった直後の値の大きさが、直前の合計より大きい(12345−23456=−11111 は良いが、12345−30000=−17655 は数える)
    直前の合計が0(先頭の項が引き算のときなど)は、正から負へ変わったことにならないので数えない。"""
    if depth=="any":
        return 0
    count=0
    total=0
    for term in terms:
        new_total=total+term
        if total>0 and new_total<0:
            extra_digits=len(str(-term))-len(str(total))
            if depth=="same" and extra_digits>0:
                count+=1
            elif depth=="digits" and extra_digits>1:
                count+=1
            elif depth=="shallow" and -new_total>total:
                count+=1
        total=new_total
    return count


def can_cross_within_depth(skeleton,depth):
    """この骨組み(符号・桁数・先頭の数字)から、下の桁をどう選んでも、CROSSING_DEPTHの範囲で
    負にすることができないならFalse。山登りをしても無駄な骨組みを、早めに見分けるために使う。
    合計が取りうる範囲(lowest〜highest)だけで判断するので、Trueでも必ず作れるとは限らない。"""
    signs=skeleton["signs"]
    if depth=="any" or signs[0]<0:
        return True
    allowed_extra={"same":0,"digits":1}.get(depth)

    lowest=0
    highest=0
    for sign,length,leading_digit in zip(signs,skeleton["term_lengths"],skeleton["leading_digits"]):
        smallest_term=leading_digit*10**(length-1)
        largest_term=(leading_digit+1)*10**(length-1)-1
        if sign>0:
            lowest+=smallest_term
            highest+=largest_term
            continue
        if allowed_extra is None:
            is_too_large=smallest_term>2*highest   #"shallow": 負になった直後の値が、必ず直前の合計を超える
        else:
            is_too_large=length-len(str(highest))>allowed_extra
        if is_too_large:
            return False   #必ず、大きすぎる引き算で負になる
        if largest_term>lowest:
            return True    #ここで負にできるかもしれない
        lowest-=largest_term
        highest-=smallest_term
    return False   #一度も負にならない


#繰り上がり階級の境目は、同じ条件で試しに作った問題の分布から決める。
#条件ごとに毎回計算すると遅いので、結果を覚えておく
_carry_scale_cache={}


def carry_scale_key(settings):
    """繰り上がり・繰り下がりの範囲を覚えておくときの、条件の見分け方。
    回数に影響しない項目は含めない。連続・一括の指定も含めない
    (「少・中・多」の基準は、連続・一括を指定しても変えない)。"""
    ignored_keys=("NUM","CARRY_LEVEL","ALLOW_RELAXED","TIME_LIMIT_SECONDS")+RUN_CONDITION_KEYS
    return tuple(sorted(
        (key,value) for key,value in settings.items() if key not in ignored_keys
    ))


def get_carry_scale(settings):
    """その条件で「到達できる繰り上がり・繰り下がりの回数の範囲」と、階級(少/中/多)の境目を返す。
    戻り値: (最小, 少と中の境目, 中と多の境目, 最大)。試作で1問も作れなければNone。

    階級の境目は、範囲を3等分して決める。
    範囲は、繰り上がりを最小にする狙い・最大にする狙いで試しに作った問題から求める
    (普通に作った問題の回数は、ほぼ真ん中付近に集まって幅が狭く、
     そのまま3等分しても階級の差が小さすぎるため)。
    桁数・口数が違えば取りうる回数も違うため、固定の回数ではなく、条件ごとに決めている。
    結果は、作成結果の画面の目盛り(problem_scales.py)にも使う。"""
    settings={**settings,**{key:None for key in RUN_CONDITION_KEYS}}
    cache_key=carry_scale_key(settings)
    if cache_key not in _carry_scale_cache:
        feasible_negatives=max_negative_count(
            settings["UNIT"],settings["ALLOW_NEGATIVE_FIRST"],settings["ALLOW_NEGATIVE_LAST"],
            settings["MAX_CONSECUTIVE_NEGATIVES"]
        )
        #目標の範囲を「0回以下」にすると最小化、「非常に大きい回数以上」にすると最大化になる
        minimizing_band=(0,0)
        maximizing_band=(10**6,None)

        lowest_totals=[]
        highest_totals=[]
        for _ in range(CARRY_SPAN_SAMPLE_COUNT):
            for band,totals in ((minimizing_band,lowest_totals),(maximizing_band,highest_totals)):
                found=search_one_problem(
                    settings,feasible_negatives,band,
                    time.monotonic()+CARRY_SPAN_TIME_SECONDS
                )
                if found is not None:
                    totals.append(problem_metrics.analyze_problem(found[0])["carry_borrow_total"])

        if not lowest_totals or not highest_totals:
            _carry_scale_cache[cache_key]=None
        else:
            #試作のばらつき(たまたま良い/悪い結果)に引きずられないよう、中央値を使う
            span_low=statistics.median(lowest_totals)
            span_high=max(span_low,statistics.median(highest_totals))
            third=(span_high-span_low)/3
            _carry_scale_cache[cache_key]=(
                span_low,round(span_low+third),round(span_high-third),span_high
            )
    return _carry_scale_cache[cache_key]


def get_carry_band(settings):
    """繰り上がり・繰り下がりの回数階級(low/mid/high)を、回数の範囲(下限,上限)に直す。
    上限がNoneなら上限なし。階級がNone(指定なし)ならNoneを返す。
    low = 範囲の下3分の1 / mid = 真ん中 / high = 上3分の1(境目はget_carry_scale()が決める)。"""
    level=settings["CARRY_LEVEL"]
    if level is None:
        return None
    scale=get_carry_scale(settings)
    if scale is None:
        return None
    _,low_edge,high_edge,_=scale
    return {"low":(0,low_edge),"mid":(low_edge,high_edge),"high":(high_edge,None)}[level]


#==============================
# 1問を探す
#==============================

def search_one_problem(settings,feasible_negatives,carry_band,deadline):
    """条件に合う問題を1問探す。

    骨組みを作って数字を引き、条件に合わなければ「1つの項の数字だけを引き直して、
    点数が悪化しなければ採用する」を繰り返して改善する(山登り)。
    改善が頭打ちになったら骨組みから作り直す。deadline(time.monotonic()の時刻)を
    過ぎたら打ち切る。

    戻り値: (terms, failed) ... termsは符号付きの項のリスト、failedは満たせなかった条件名のリスト
            (空なら完全に条件を満たしている)。
            一度も問題を組み立てられなかった場合(同じ数字の制限が厳しすぎるなど)はNone。"""
    unit_count=settings["UNIT"]
    is_loose=(settings["SAME_DIGIT_MODE"]=="loose")
    moves_per_skeleton=min(200,max(10,unit_count*4))

    best=None   #(点数, terms, failed)

    for attempt in range(MAX_SKELETON_ATTEMPTS):
        if attempt>0 and time.monotonic()>deadline:
            break

        skeleton=build_skeleton(settings,feasible_negatives)
        #下の桁をどう選んでも条件に合わない骨組みは、数字を引く前に捨てる
        #(妥協の候補が1つもないときだけ、下で候補に残す)
        can_cross=can_cross_within_depth(skeleton,settings["CROSSING_DEPTH"])
        if not can_cross and best is not None:
            continue
        digits_per_term=draw_all_terms(skeleton,settings)
        if digits_per_term is None:
            continue

        signs=skeleton["signs"]
        term_lengths=skeleton["term_lengths"]
        leading_digits=skeleton["leading_digits"]

        terms=make_terms(digits_per_term,signs)
        score,failed=evaluate_candidate(terms,settings,carry_band)
        if score==0:
            return terms,[]

        if not can_cross:
            best=(score,terms,failed)
            continue

        #1つの項の数字だけを引き直して、条件に近づけてみる(最上位の数字・桁数・符号は変えない)
        redrawable_indexes=[i for i in range(unit_count) if term_lengths[i]>=2]
        for _ in range(moves_per_skeleton):
            if not redrawable_indexes or time.monotonic()>deadline:
                break

            term_index=random.choice(redrawable_indexes)
            #項をまたぐ並びの設定に従う(12月18日まで、オフでも引き直しのときは制限していた)
            cross_term=settings["CROSS_TERM_DIGIT_RULE"]
            previous_last_digit=(
                digits_per_term[term_index-1][-1] if term_index>0 and cross_term else None
            )
            next_leading_digit=None
            next_second_digit=None
            if term_index+1<unit_count and cross_term:
                next_leading_digit=leading_digits[term_index+1]
                if len(digits_per_term[term_index+1])>=2:
                    next_second_digit=digits_per_term[term_index+1][1]

            new_digits=draw_term_digits(
                term_lengths[term_index],leading_digits[term_index],
                previous_last_digit,next_leading_digit,next_second_digit,
                calc_same_digit_cap(term_lengths[term_index],settings),is_loose
            )
            if new_digits is None:
                continue

            new_terms=list(terms)
            new_terms[term_index]=int("".join(str(d) for d in new_digits))*signs[term_index]
            new_score,new_failed=evaluate_candidate(new_terms,settings,carry_band)
            if new_score<=score:
                digits_per_term[term_index]=new_digits
                terms=new_terms
                score=new_score
                failed=new_failed
                if score==0:
                    return terms,[]

        if best is None or score<best[0]:
            best=(score,terms,failed)

    if best is None:
        return None
    return best[1],best[2]


#==============================
# 公開関数
#==============================

def generate_problem_details(config):
    """configの条件から、問題をNUM問ぶん作り、詳細つきで返す。

    戻り値: 辞書のリスト。1問ごとに
        "terms":   符号付きの項のリスト
        "total":   答え
        "metrics": problem_metrics.analyze_problem()の結果(繰り上がり回数など)
        "relaxed": 満たせなかった条件名のリスト(RELAX_LABELSのキー)。空なら条件を全て満たしている
    条件の組み合わせが実現不可能な場合や、ALLOW_RELAXEDがFalseで条件を満たせなかった場合は、
    ProblemGenerationErrorを送出する。"""
    errors,_warnings=check_config(config)
    if errors:
        raise ProblemGenerationError("\n".join(errors))

    settings=normalize_config(config)
    feasible_negatives=max_negative_count(
        settings["UNIT"],settings["ALLOW_NEGATIVE_FIRST"],settings["ALLOW_NEGATIVE_LAST"],
        settings["MAX_CONSECUTIVE_NEGATIVES"]
    )
    carry_band=get_carry_band(settings)

    details=[]
    for problem_index in range(settings["NUM"]):
        deadline=time.monotonic()+settings["TIME_LIMIT_SECONDS"]
        found=search_one_problem(settings,feasible_negatives,carry_band,deadline)

        if found is None:
            raise ProblemGenerationError(
                f"{problem_index+1}問目: 桁数{settings['MIN']}〜{settings['MAX']}、"
                f"口数{settings['UNIT']}の条件では、同じ数字の出現制限を守った問題を"
                "作れませんでした。制限を「できるだけ(loose)」にするか、条件を見直してください。"
            )

        terms,failed=found
        if failed and not settings["ALLOW_RELAXED"]:
            labels="、".join(RELAX_LABELS[name] for name in failed)
            raise ProblemGenerationError(
                f"{problem_index+1}問目: 制限時間内に条件({labels})を満たす問題を"
                "作れませんでした。条件を見直してください。"
            )

        details.append({
            "terms":terms,
            "total":sum(terms),
            "metrics":problem_metrics.measure_problem(terms),
            "relaxed":failed,
        })

    return details


def to_legacy_format(detail,digit_max):
    """generate_problem_details()の1問ぶんを、従来の形式
    [項, 項, ..., 区切り線, 合計] に直す。画面表示・PDF出力・記録が期待している形。"""
    return list(detail["terms"])+["-"*(digit_max+2),detail["total"]]


def build_relaxed_notes(details):
    """妥協生成された問題について、画面に表示できる日本語のメッセージのリストを作る。"""
    notes=[]
    for index,detail in enumerate(details):
        if detail["relaxed"]:
            labels="、".join(RELAX_LABELS[name] for name in detail["relaxed"])
            notes.append(
                f"{index+1}問目: {labels}を満たせなかったため、最も近い問題を採用しました"
            )
    return notes


def generate_problems(config):
    """configの条件から、問題(従来形式のリスト)をNUM問ぶん生成して返す。
    従来のgenerate_problems()と同じ形式を返すので、呼び出し側(main.pyなど)は
    そのまま使える。詳細(指標・妥協の有無)が必要なときは
    generate_problem_details()を使うこと。"""
    details=generate_problem_details(config)
    digit_max=max(config["MAX"],config["MIN"])

    problems=[to_legacy_format(detail,digit_max) for detail in details]

    if len(problems)<5:
        for _ in range(5-len(problems)):
            problems.append("")

    return problems


def generate_problems_threaded(config,result_queue):
    """generate_problems()を実行し、結果をresult_queueに入れる。
    別スレッドから呼ばれる想定(main.pyのD_subwin参照)。

    result_queueに入る値は次のいずれかの辞書:
        成功時: {"problems": [...], "details": [...], "notes": [...]}
                problemsは従来形式。detailsは1問ごとの指標・妥協情報、
                notesは「条件を満たせなかった」「条件に注意が必要」といった日本語の通知
                (呼び出し側が表示に使える。使わなくても従来通り動く)。
        失敗時: {"error": "エラーメッセージ"}
    呼び出し側がこの形を見て処理を分ける。
    """
    try:
        _errors,warnings=check_config(config)
        details=generate_problem_details(config)
        digit_max=max(config["MAX"],config["MIN"])

        problems=[to_legacy_format(detail,digit_max) for detail in details]
        if len(problems)<5:
            for _ in range(5-len(problems)):
                problems.append("")

        result_queue.put({
            "problems":problems,
            "details":details,
            "notes":warnings+build_relaxed_notes(details),
        })
    except Exception as e:
        #生成スレッド内で起きた例外は、そのままだと誰にも気づかれず
        #アプリが「生成中...」のまま固まって見えてしまうため、
        #必ずqueue経由でメインスレッドに伝える。
        result_queue.put({"error":str(e)})


def analyze_digit_distribution(problems):
    """generate_problems()の戻り値から、実際に使われた数字(0〜9)の
    出現回数を数える。区切り線・合計(各問題の末尾2要素)は対象外。
    問題数がNUM<5のときのパディング用の""は無視する。

    戻り値: {"0":件数, "1":件数, ..., "9":件数}
    (JSON保存を想定してキーは文字列にしている)
    """
    counts={str(d):0 for d in range(10)}

    for problem in problems:
        if problem=="":
            continue
        numbers=[t for t in problem if isinstance(t,int)][:-1]
        for n in numbers:
            for ch in str(abs(n)):
                counts[ch]+=1

    return counts
